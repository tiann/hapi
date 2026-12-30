import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import {
    captureCursorCatalogOriginIdentity,
    cursorExecutableIdentityEqual,
    cursorExecutableIdentityFromResolvedPath,
    getCursorCatalogProfileDir,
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

const OFFICIAL_CURSOR_AGENT_PS1 = [
    '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
    'if (Test-Path "$scriptPath\\node.exe") {',
    '    & "$scriptPath\\node.exe" "$scriptPath\\index.js" $args',
    '    exit $LASTEXITCODE',
    '}',
    '$versionDir = Get-ChildItem -Path "$scriptPath\\versions" -Directory',
    '$nodePath = "$scriptPath\\versions\\$versionName\\node.exe"',
    '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
    ''
].join('\n');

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
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }
            ],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [{ modelId: 'composer-2.5', name: 'Composer 2.5' }]
        });
        const source = readSharedCursorModelsCacheEnvelope();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }
            ],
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
            availableModels: [
                { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }
            ],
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

    test('drops an inherited variant SKU when a preserveCapture merge lands on a bare-only, non-parameterized catalog', () => {
        // Family membership alone is not enough: `existing` captured
        // 'gpt-5.5-high' when the catalog carried a parameterized wire that
        // could express it. This write's own catalog is bare-only (no
        // bracket wire, not parameterized) -- the apply path it is about to
        // make live cannot express the variant, so merging it back in by
        // family match alone would resurrect a SKU the picker cannot apply.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=true]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=true]',
            cliModelSkus: [{ modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }]
        });
        const source = readSharedCursorModelsCacheEnvelope();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5',
            cliModelSkus: []
        }, {
            preserveCapture: true,
            expectedCapturedAt: source?.capturedAt,
            expectedRevision: source?.revision ?? 0
        });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high');
    });

    test('merges a previously confirmed SKU into a later live write from the same executable+profile that does not resupply it', () => {
        // Unlike the preserveCapture merge above, this is two ordinary live
        // writes (e.g. two enrichment cycles) for the SAME install. The
        // second cycle's own probe/ACP response did not happen to surface
        // gpt-5.5-high again -- that must not erase it, or confirmed SKUs
        // would flicker in and out depending on what each individual cycle
        // happened to return, not what the install actually supports.
        const binary = join(testHapiHome, 'cursor-agent-sku-merge');
        writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const identity = cursorExecutableIdentityFromResolvedPath(binary)!;
        const capture = { capturedAt: Date.now(), cursorExecutable: identity, cursorProfile: '/home/x/.cursor' };

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }]
        }, { capture });
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high');

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: []
        }, { capture: { ...capture, capturedAt: capture.capturedAt + 1000 } });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high');
    });

    test('does not carry a confirmed SKU into a later live write from a different executable', () => {
        const binaryA = join(testHapiHome, 'cursor-agent-sku-a');
        writeFileSync(binaryA, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const binaryB = join(testHapiHome, 'cursor-agent-sku-b');
        writeFileSync(binaryB, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 2)]));
        const identityA = cursorExecutableIdentityFromResolvedPath(binaryA)!;
        const identityB = cursorExecutableIdentityFromResolvedPath(binaryB)!;

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }]
        }, { capture: { capturedAt: Date.now(), cursorExecutable: identityA, cursorProfile: '/home/x/.cursor' } });
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high');

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: []
        }, { capture: { capturedAt: Date.now() + 1000, cursorExecutable: identityB, cursorProfile: '/home/x/.cursor' } });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high');
    });

    test('does not reject a same-identity live write just because a DIFFERENT profile published a later capturedAt', () => {
        // The age-rejection check ("an older session must not replace a
        // newer live capture") used to compare `existing.capturedAt`
        // against this write's own capturedAt with no identity gate --
        // `existing` can belong to a totally different profile sharing this
        // cache file, whose own timestamp says nothing about whether THIS
        // write is older than anything in ITS OWN lineage. A's second
        // publish here is legitimately newer than A's own first, but older
        // than B's unrelated capturedAt in between -- it must still land.
        const binaryA = join(testHapiHome, 'cursor-agent-age-a');
        writeFileSync(binaryA, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const binaryB = join(testHapiHome, 'cursor-agent-age-b');
        writeFileSync(binaryB, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 2)]));
        const identityA = cursorExecutableIdentityFromResolvedPath(binaryA)!;
        const identityB = cursorExecutableIdentityFromResolvedPath(binaryB)!;
        const t0 = Date.now();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, { capture: { capturedAt: t0, cursorExecutable: identityA, cursorProfile: '/home/profile-a/.cursor' } });

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'claude-opus-4-8[fast=false]', name: 'claude-opus-4-8' }],
            currentModelId: 'claude-opus-4-8[fast=false]'
        }, { capture: { capturedAt: t0 + 10_000, cursorExecutable: identityB, cursorProfile: '/home/profile-b/.cursor' } });

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6[fast=false]'
        }, { capture: { capturedAt: t0 + 5_000, cursorExecutable: identityA, cursorProfile: '/home/profile-a/.cursor' } });

        expect(readSharedCursorModelsCache()?.currentModelId).toBe('gpt-5.6[fast=false]');
    });

    test('rejects a stale reseed from a pre-upgrade executable after the same profile already published a newer capture', () => {
        // The age-rejection check is gated on PROFILE, not full executable
        // identity. A Cursor upgrade changes the executable fingerprint
        // without changing the profile -- a stale reseed from the
        // not-yet-upgraded session must still lose to the upgraded
        // executable's later, same-profile capture, even though their
        // identities differ.
        const binaryOld = join(testHapiHome, 'cursor-agent-upgrade-old');
        writeFileSync(binaryOld, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const binaryNew = join(testHapiHome, 'cursor-agent-upgrade-new');
        writeFileSync(binaryNew, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 2)]));
        const identityOld = cursorExecutableIdentityFromResolvedPath(binaryOld)!;
        const identityNew = cursorExecutableIdentityFromResolvedPath(binaryNew)!;
        const t0 = Date.now();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, { capture: { capturedAt: t0, cursorExecutable: identityOld, cursorProfile: '/home/profile-x/.cursor' } });

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6[fast=false]'
        }, { capture: { capturedAt: t0 + 10_000, cursorExecutable: identityNew, cursorProfile: '/home/profile-x/.cursor' } });

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.4[fast=false]', name: 'gpt-5.4' }],
            currentModelId: 'gpt-5.4[fast=false]'
        }, { capture: { capturedAt: t0 + 5_000, cursorExecutable: identityOld, cursorProfile: '/home/profile-x/.cursor' } });

        expect(readSharedCursorModelsCache()?.currentModelId).toBe('gpt-5.6[fast=false]');
    });

    test('does not let a concurrent capture for a different Cursor profile corrupt an ambient write\'s own profile stamp', () => {
        // captureCursorCatalogOriginIdentity/liveCatalogCapture's fallback
        // used to be single process-wide slots, not keyed by profile. Once
        // two different profiles' capture cycles can genuinely run
        // concurrently in this process (cursorModels.ts's inflightByProfile),
        // a profile-B capture landing while profile A's write is about to
        // fall back to the shared identity would stamp A's disk envelope
        // with B's profile string -- the exact cross-profile contamination
        // this file's write-time identity gates exist to prevent, reached
        // through this fallback instead of a caller-supplied capture.
        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-origin-profile-a-'));
        const profileB = mkdtempSync(join(tmpdir(), 'hapi-cursor-origin-profile-b-'));
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        try {
            process.env.CURSOR_CONFIG_DIR = profileA;
            const resolvedProfileA = getCursorCatalogProfileDir();

            // Ambient write for profile A: no explicit capture, so it falls
            // back to the shared identity machinery and lazily captures
            // profile A's own origin under this same ambient profile.
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[fast=false]'
            });
            expect(readSharedCursorModelsCacheEnvelope()?.cursorProfile).toBe(resolvedProfileA);

            // A concurrent cold-discovery cycle for a DIFFERENT profile
            // captures its own identity in the shared store while profile
            // A's own entry is sitting there. CURSOR_CONFIG_DIR is an
            // absolute path, so passing `cwd: profileB` alone would be a
            // no-op (an absolute env value makes path.resolve ignore cwd
            // entirely) -- the env var itself has to change to really
            // represent a different profile's process/capture.
            process.env.CURSOR_CONFIG_DIR = profileB;
            captureCursorCatalogOriginIdentity({ cwd: profileB });
            process.env.CURSOR_CONFIG_DIR = profileA;

            // Still profile A's ambient write -- CURSOR_CONFIG_DIR is back
            // to profile A. Must still stamp as profile A, not the other
            // profile's capture that just landed.
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[fast=false]'
            });
            expect(readSharedCursorModelsCacheEnvelope()?.cursorProfile).toBe(resolvedProfileA);
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            rmSync(profileA, { recursive: true, force: true });
            rmSync(profileB, { recursive: true, force: true });
        }
    });

    test('rejects a preserveCapture write that supplies no expectation when a different write already landed on disk', () => {
        // The scenario the :924 fix's own sibling gap depends on: a caller
        // read NO envelope at all (first write attempt for its own profile,
        // so none of expectedRevision/expectedCapturedAt/
        // expectedAvailableModelIds could be computed), then before this
        // write's own lock-protected read, a DIFFERENT profile's write
        // landed first -- now reachable, since concurrent cold-discovery
        // cycles for different profiles can both be in flight
        // (inflightByProfile). preserveCapture's contract ("add rows under
        // whatever install is already on disk") must not silently adopt
        // that other write's identity just because no expectation was
        // supplied to check against.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }]
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        });
        const foreignEnvelope = readSharedCursorModelsCacheEnvelope();
        expect(foreignEnvelope?.cursorProfile).toBe('/some/other/profile/.cursor');

        // No expectedRevision/expectedCapturedAt/expectedAvailableModelIds --
        // this caller never read an envelope to compute one from.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]',
            cliModelSkus: [{ modelId: 'composer-2.5-variant', name: 'Composer Variant' }]
        }, { preserveCapture: true });

        const afterEnvelope = readSharedCursorModelsCacheEnvelope();
        expect(afterEnvelope?.cursorProfile).toBe('/some/other/profile/.cursor');
        expect(afterEnvelope?.response.currentModelId).toBe('gpt-5.5[fast=false]');
        expect(afterEnvelope?.response.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('composer-2.5-variant');
    });

    test('inherits a persisted live-discovered family on a write that supplies no fresh extraFamilyBases, for the same executable+profile', () => {
        // Isolates the write layer's own inheritance from enrichment's: no
        // probe runs here at all, so if writeSharedCursorModelsCache did not
        // independently carry `existing.liveDiscoveredFamilyBases` forward,
        // grok-5 (absent from availableModels, same as a retired family)
        // would be stripped on the second write regardless of what any
        // caller passed as extraFamilyBases.
        const binary = join(testHapiHome, 'cursor-agent');
        writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const identity = cursorExecutableIdentityFromResolvedPath(binary)!;
        const capture = { capturedAt: Date.now(), cursorExecutable: identity, cursorProfile: '/home/x/.cursor' };

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture, extraFamilyBases: ['grok-5'] });
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);
    });

    test('does not inherit persisted live-discovered bases across a different executable', () => {
        const binaryA = join(testHapiHome, 'cursor-agent-a');
        writeFileSync(binaryA, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const binaryB = join(testHapiHome, 'cursor-agent-b');
        writeFileSync(binaryB, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 2)]));
        const identityA = cursorExecutableIdentityFromResolvedPath(binaryA)!;
        const identityB = cursorExecutableIdentityFromResolvedPath(binaryB)!;

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now(), cursorExecutable: identityA, cursorProfile: '/home/x/.cursor' }, extraFamilyBases: ['grok-5'] });
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now() + 1000, cursorExecutable: identityB, cursorProfile: '/home/x/.cursor' } });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual([]);
    });

    test('cursorExecutableIdentityEqual treats two unverifiable identities as equal only when their selector also matches', () => {
        const binary = join(testHapiHome, 'cursor-agent-equal');
        writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
        const identity = cursorExecutableIdentityFromResolvedPath(binary)!;

        // Both unverifiable (null), same selector (both unset) -- a
        // legitimate, supported state for some launcher wrapper shapes, not
        // an error -- counts as equal here. Every caller also separately
        // requires the profile string to match, so this alone is never
        // sufficient to cross two installs. resolvedPath held at (null,
        // null) throughout this block so only the selector dimension varies
        // -- resolvedPath's own matrix is the next test.
        expect(cursorExecutableIdentityEqual(null, null, null, null, null, null)).toBe(true);
        expect(cursorExecutableIdentityEqual(undefined, undefined, undefined, undefined, undefined, undefined)).toBe(true);
        // Legacy-absent (undefined, e.g. an on-disk envelope written before
        // this field existed) vs unset (null, e.g. a runtime with no
        // HAPI_CURSOR_PATH configured) -- these MUST compare equal, or
        // every existing cache entry would mismatch its own identity the
        // first time this field is read after being added, dropping
        // retention for every unfingerprintable launcher on every machine
        // (reintroducing #3107 via a schema addition, not a logic bug).
        expect(cursorExecutableIdentityEqual(null, null, null, undefined, null, null)).toBe(true);
        expect(cursorExecutableIdentityEqual(null, null, undefined, null, null, null)).toBe(true);
        // Both unverifiable, SAME explicitly selected override -- still equal.
        expect(cursorExecutableIdentityEqual(null, null, '/opt/cursor/agent', '/opt/cursor/agent', null, null)).toBe(true);
        // Both unverifiable, DIFFERENT selected override -- an operator
        // explicitly pointed at a different install. Must not match even
        // though neither side can be fingerprinted (this is the concrete
        // case a silent in-place upgrade, tiann/hapi#3118, is NOT: there
        // the override itself never changes).
        expect(cursorExecutableIdentityEqual(null, null, '/opt/cursor/agent', '/opt/cursor-canary/agent', null, null)).toBe(false);
        // Both unverifiable, one side has no override set and the other
        // does -- a real configuration change, must not match.
        expect(cursorExecutableIdentityEqual(null, null, null, '/opt/cursor/agent', null, null)).toBe(false);
        expect(cursorExecutableIdentityEqual(null, null, '/opt/cursor/agent', null, null, null)).toBe(false);
        // Asymmetric -- one side verified, one not -- is NOT equal
        // regardless of selector. A real identity change (or an identity
        // that just became verifiable) must not silently match an
        // unverifiable one.
        expect(cursorExecutableIdentityEqual(identity, null, null, null, null, null)).toBe(false);
        expect(cursorExecutableIdentityEqual(null, identity, null, null, null, null)).toBe(false);
        // Both verified and identical -- still equal, unchanged behavior
        // (selector is irrelevant once identity itself is verified).
        expect(cursorExecutableIdentityEqual(identity, identity, null, null, null, null)).toBe(true);
    });

    test('cursorExecutableIdentityEqual treats two unverifiable identities as equal only when their resolved launcher path also matches', () => {
        // Mirrors the selector matrix above, for resolvedPath -- the
        // discriminator tiann/hapi#1753's review added for two opaque
        // wrappers at DIFFERENT PATH locations (no HAPI_CURSOR_PATH
        // override at all, so the selector alone cannot tell them apart).
        // selector held at (null, null) throughout so only resolvedPath varies.
        expect(cursorExecutableIdentityEqual(null, null, null, null, null, null)).toBe(true);
        expect(cursorExecutableIdentityEqual(null, null, null, null, undefined, undefined)).toBe(true);
        // Legacy-absent (undefined, an on-disk envelope written before this
        // field existed) vs unset (null, a runtime that also resolves
        // nothing) -- MUST compare equal. Note this pair does NOT by itself
        // prove the wildcard behaviour: naive (a ?? null) === (b ?? null)
        // ALSO treats undefined and null as equivalent, so both
        // implementations pass this specific pair.
        expect(cursorExecutableIdentityEqual(null, null, null, null, null, undefined)).toBe(true);
        expect(cursorExecutableIdentityEqual(null, null, null, null, undefined, null)).toBe(true);
        // The pair that actually discriminates: legacy-absent (undefined)
        // vs a runtime that resolves a REAL path (unlike cursorSelector,
        // resolvedPath's normal live value on a working install is a
        // string, not null -- this is the actual legacy-migration case,
        // and the one a naive ?? comparison gets wrong: (undefined ?? null)
        // !== ('/opt/cursor/agent' ?? null) would reject a legacy envelope
        // against its own still-current install the first time this field
        // is read after upgrading).
        expect(cursorExecutableIdentityEqual(null, null, null, null, undefined, '/opt/cursor/agent')).toBe(true);
        expect(cursorExecutableIdentityEqual(null, null, null, null, '/opt/cursor/agent', undefined)).toBe(true);
        // Both unverifiable, SAME resolved path -- still equal.
        expect(cursorExecutableIdentityEqual(null, null, null, null, '/opt/cursor/agent', '/opt/cursor/agent')).toBe(true);
        // Both unverifiable, DIFFERENT resolved path -- PATH pointed at two
        // different wrapper locations. Must not match even with no
        // HAPI_CURSOR_PATH override on either side (this is the case a
        // silent in-place upgrade at the SAME path, tiann/hapi#3118, is
        // NOT: there the resolved path itself never changes).
        expect(cursorExecutableIdentityEqual(null, null, null, null, '/opt/cursor/agent', '/opt/cursor-canary/agent')).toBe(false);
        // One side resolved a path, the other resolved nothing at all (Cursor
        // not found on PATH) -- must not match.
        expect(cursorExecutableIdentityEqual(null, null, null, null, null, '/opt/cursor/agent')).toBe(false);
        expect(cursorExecutableIdentityEqual(null, null, null, null, '/opt/cursor/agent', null)).toBe(false);
    });

    test('inherits persisted live-discovered bases across a write with an unverifiable executable identity, same profile', () => {
        // The write's own identity has a null cursorExecutable -- a
        // legitimate, supported state (see cursorExecutableIdentityEqual's
        // own tests), not an error. Before the fix, cursorCaptureIdentityMatchesExisting
        // always returned false whenever either side's executable was null,
        // so liveDiscoveredFamilyBases got dropped to [] on every write for
        // this whole launcher class, permanently -- reopening #3107 for it.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/home/x/.cursor' }, extraFamilyBases: ['grok-5'] });
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now() + 1000, cursorExecutable: null, cursorProfile: '/home/x/.cursor' } });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);
    });

    test('does not inherit persisted live-discovered bases across two unverifiable identities with different HAPI_CURSOR_PATH selectors, same profile', () => {
        // Same profile and both sides unverifiable is not sufficient alone --
        // an operator explicitly pointing HAPI_CURSOR_PATH at a different
        // install is a real identity change this PR's own loosening would
        // otherwise paper over. The selector has to match too.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/home/x/.cursor', cursorSelector: '/opt/cursor/agent' },
            extraFamilyBases: ['grok-5']
        });
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, {
            capture: { capturedAt: Date.now() + 1000, cursorExecutable: null, cursorProfile: '/home/x/.cursor', cursorSelector: '/opt/cursor-canary/agent' }
        });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual([]);
    });

    test('inherits persisted live-discovered bases from a legacy envelope with no cursorSelector key, when no override is configured', () => {
        // A cache file written before this field existed has no
        // `cursorSelector` key in its raw JSON at all -- parses to
        // `undefined`. That must compare EQUAL to a runtime with no
        // HAPI_CURSOR_PATH set (also normalized to null), or every existing
        // on-disk cache would mismatch its own identity on first read after
        // this field was added, dropping retention for every
        // unfingerprintable launcher on every machine -- reintroducing
        // #3107 via a schema addition, not a logic bug. (Unset-vs-set must
        // still compare different -- see the sibling test above; this one
        // is specifically legacy-absent vs unset, which must compare same.)
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true });
        writeFileSync(join(testHapiHome, 'cache', 'cursor-models.json'), JSON.stringify({
            version: 2,
            capturedAt: Date.now(),
            cursorExecutable: null,
            cursorProfile: '/home/x/.cursor',
            liveDiscoveredFamilyBases: ['grok-5'],
            response: {
                success: true,
                availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[fast=false]',
                cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
            }
            // cursorSelector key intentionally absent -- this is the point.
        }));
        expect(readSharedCursorModelsCacheEnvelope()?.cursorSelector).toBeNull();

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, {
            // capture also omits cursorSelector -- simulating a runtime
            // where getCursorPathOverride() resolves 'unset'.
            capture: { capturedAt: Date.now() + 1000, cursorExecutable: null, cursorProfile: '/home/x/.cursor' }
        });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);
    });

    test('does not inherit persisted live-discovered bases across two unverifiable identities with different profiles', () => {
        // Both sides unverifiable is not sufficient alone -- the profile
        // string (an independent, realpath'd filesystem path) still has to
        // match, or two genuinely different unverifiable installs sharing
        // this cache file would cross-contaminate each other's provenance.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/home/profile-a/.cursor' }, extraFamilyBases: ['grok-5'] });
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5']);

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { capture: { capturedAt: Date.now() + 1000, cursorExecutable: null, cursorProfile: '/home/profile-b/.cursor' } });

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5');
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual([]);
    });

    test('identifies the versions payload behind a Windows launcher shim', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-shim-identity-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), OFFICIAL_CURSOR_AGENT_PS1);
            writeFileSync(
                shim,
                '@echo off\r\nset "SCRIPT_DIR=%~dp0"\r\nif "%SCRIPT_DIR:~-1%"=="\\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"\r\npowershell -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n'
            );
            writeFileSync(join(payloadDir, 'node.exe'), 'node-v1');
            writeFileSync(join(payloadDir, 'index.js'), 'index-v1');

            const first = cursorExecutableIdentityFromResolvedPath(shim);
            expect(first?.realPath).toBe(join(payloadDir, 'index.js'));

            const upgradedDir = join(root, 'versions', '2026.02.01-bbbbbbb');
            mkdirSync(upgradedDir, { recursive: true });
            writeFileSync(join(upgradedDir, 'node.exe'), 'node-v2');
            writeFileSync(join(upgradedDir, 'index.js'), 'index-v2');

            const second = cursorExecutableIdentityFromResolvedPath(shim);
            expect(second?.realPath).toBe(join(upgradedDir, 'index.js'));
            expect(second?.realPath).not.toBe(first?.realPath);

            writeFileSync(join(upgradedDir, 'index.js'), 'index-v2-rewritten');
            const rewritten = cursorExecutableIdentityFromResolvedPath(shim);
            expect(rewritten?.realPath).toBe(join(upgradedDir, 'index.js'));
            expect(rewritten?.size).not.toBe(second?.size);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('dates the versions payload, not a stale unused sibling, for a versions-only launcher', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-versions-only-stale-sibling-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(payloadDir, 'node.exe'), 'node-real');
            writeFileSync(join(payloadDir, 'index.js'), 'real-v1');
            // A managed install switched to versions-only -- the launcher's
            // own text never checks for a sibling payload at all -- but an
            // unused node.exe/index.js from an earlier layout is still
            // sitting directly beside the ps1.
            writeFileSync(join(root, 'node.exe'), 'node-unused');
            writeFileSync(join(root, 'index.js'), 'unused-v1');
            writeFileSync(join(root, 'cursor-agent.ps1'), [
                '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
                '$versionDir = Get-ChildItem -Path "$scriptPath\\versions" -Directory',
                '$nodePath = "$scriptPath\\versions\\$versionName\\node.exe"',
                '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
                ''
            ].join('\n'));
            writeFileSync(
                shim,
                '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n'
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)?.realPath).toBe(join(payloadDir, 'index.js'));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity when a PowerShell launcher binds $scriptPath to another installation, even though usage matches the official pattern', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-ps1-unbound-scriptpath-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(payloadDir, 'node.exe'), 'node-unused');
            writeFileSync(join(payloadDir, 'index.js'), 'unused-v1');
            // $scriptPath is a hardcoded path to a different install rather
            // than the script's own location, but the usage lines beside it
            // match the official pattern exactly ($scriptPath\node.exe,
            // $scriptPath\index.js). Only the assignment's own right-hand
            // side distinguishes this from the real launcher.
            const otherInstall = join(root, 'other-install');
            const otherPayload = join(otherInstall, 'versions', '2027.01.01-ccccccc');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');
            writeFileSync(join(root, 'cursor-agent.ps1'), [
                `$scriptPath = "${otherInstall.replace(/\\/g, '\\\\')}"`,
                'if (Test-Path "$scriptPath\\node.exe") {',
                '    & "$scriptPath\\node.exe" "$scriptPath\\index.js" $args',
                '    exit $LASTEXITCODE',
                '}',
                ''
            ].join('\n'));
            writeFileSync(
                shim,
                '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n'
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('accepts $PSScriptRoot as an equally valid self-locating binding for $scriptPath', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-ps1-psscriptroot-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(payloadDir, 'node.exe'), 'node-v1');
            writeFileSync(join(payloadDir, 'index.js'), 'index-v1');
            writeFileSync(join(root, 'cursor-agent.ps1'), [
                '$scriptPath = $PSScriptRoot',
                'if (Test-Path "$scriptPath\\node.exe") {',
                '    & "$scriptPath\\node.exe" "$scriptPath\\index.js" $args',
                '    exit $LASTEXITCODE',
                '}',
                ''
            ].join('\n'));
            writeFileSync(
                shim,
                '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n'
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)?.realPath).toBe(join(payloadDir, 'index.js'));
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('changes identity when a launcher shim is rewritten in place', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-shim-retarget-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(shim, '@echo off\r\nrem old\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n');
            writeFileSync(join(root, 'cursor-agent.ps1'), OFFICIAL_CURSOR_AGENT_PS1);
            writeFileSync(join(payloadDir, 'node.exe'), 'node-v1');
            writeFileSync(join(payloadDir, 'index.js'), 'index-v1');

            const first = cursorExecutableIdentityFromResolvedPath(shim);
            expect(first).not.toBeNull();

            writeFileSync(shim, '@echo off\r\nrem retargeted\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n');
            const second = cursorExecutableIdentityFromResolvedPath(shim);
            expect(second).not.toBeNull();
            expect(second).not.toEqual(first);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('keeps Unix identity on the versioned cursor-agent payload', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-identity-'));
        try {
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            const binary = join(payloadDir, 'cursor-agent');
            const payload = join(payloadDir, 'index.js');
            writeFileSync(binary, '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n');
            writeFileSync(join(payloadDir, 'node'), 'node');
            writeFileSync(payload, 'index');
            const identity = cursorExecutableIdentityFromResolvedPath(binary);
            expect(identity?.realPath).toBe(payload);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity for an opaque Unix wrapper', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-wrapper-'));
        try {
            const wrapper = join(root, 'agent');
            writeFileSync(wrapper, '#!/bin/sh\nexec /opt/cursor/agent "$@"\n');
            expect(cursorExecutableIdentityFromResolvedPath(wrapper)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity for an opaque Unix wrapper beside an unused payload', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-wrapper-payload-'));
        try {
            const wrapper = join(root, 'agent');
            writeFileSync(wrapper, '#!/bin/sh\nexec /opt/cursor/agent "$@"\n');
            writeFileSync(join(root, 'node'), 'node');
            writeFileSync(join(root, 'index.js'), 'unused-payload');
            expect(cursorExecutableIdentityFromResolvedPath(wrapper)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity when the official Unix launch stanza is only comments', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-comment-wrapper-'));
        try {
            const wrapper = join(root, 'agent');
            writeFileSync(
                wrapper,
                [
                    '#!/bin/sh',
                    '# SCRIPT_DIR="$(dirname "$0")"',
                    '# NODE_BIN="$SCRIPT_DIR/node"',
                    '# exec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"',
                    'exec /opt/other/agent "$@"',
                    ''
                ].join('\n')
            );
            writeFileSync(join(root, 'node'), 'node');
            writeFileSync(join(root, 'index.js'), 'unused-payload');
            expect(cursorExecutableIdentityFromResolvedPath(wrapper)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity when a Unix wrapper can fall back to another install', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-fallback-wrapper-'));
        try {
            const wrapper = join(root, 'agent');
            writeFileSync(
                wrapper,
                [
                    '#!/bin/sh',
                    'SCRIPT_DIR="$(dirname "$0")"',
                    'NODE_BIN="$SCRIPT_DIR/node"',
                    'if [ ! -x "$NODE_BIN" ]; then',
                    '  exec /opt/other/agent "$@"',
                    'fi',
                    'exec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"',
                    ''
                ].join('\n')
            );
            writeFileSync(join(root, 'node'), 'node');
            writeFileSync(join(root, 'index.js'), 'unused-payload');
            expect(cursorExecutableIdentityFromResolvedPath(wrapper)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('dates Unix identity from a realpath launcher that execs its sibling payload', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-realpath-'));
        try {
            const launcher = join(root, 'cursor-agent');
            const payload = join(root, 'index.js');
            writeFileSync(
                launcher,
                [
                    '#!/usr/bin/env bash',
                    'if command -v realpath >/dev/null 2>&1; then',
                    '  SCRIPT_DIR="$(dirname "$(realpath "$0")")"',
                    'else',
                    '  SCRIPT_DIR="$(dirname "$(readlink "$0" || echo "$0")")"',
                    'fi',
                    'NODE_BIN="$SCRIPT_DIR/node"',
                    'NODE_FLAGS="--disable-sigusr1"',
                    'if [ -n "$NODE_FLAGS" ] && "$NODE_BIN" $NODE_FLAGS --version >/dev/null 2>&1; then',
                    '  exec -a "$0" "$NODE_BIN" $NODE_FLAGS "$SCRIPT_DIR/index.js" "$@"',
                    'fi',
                    'exec -a "$0" "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"',
                    ''
                ].join('\n')
            );
            writeFileSync(join(root, 'node'), 'node');
            writeFileSync(payload, 'payload');
            expect(cursorExecutableIdentityFromResolvedPath(launcher)?.realPath).toBe(payload);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('keeps identity on a native Cursor binary that has no shebang', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-native-binary-'));
        try {
            const binary = join(root, 'cursor-agent');
            writeFileSync(binary, Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(4096, 1)]));
            const identity = cursorExecutableIdentityFromResolvedPath(binary);
            expect(identity?.realPath).toBe(binary);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('dates Unix identity from the payload when the launcher script stays put', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-payload-'));
        try {
            const payloadDir = join(root, 'install');
            mkdirSync(payloadDir, { recursive: true });
            const launcher = join(payloadDir, 'cursor-agent');
            const payload = join(payloadDir, 'index.js');
            writeFileSync(launcher, '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n');
            writeFileSync(join(payloadDir, 'node'), 'node-v1');
            writeFileSync(payload, 'payload-v1');
            const before = cursorExecutableIdentityFromResolvedPath(launcher);
            writeFileSync(payload, 'payload-v2-changed');
            const after = cursorExecutableIdentityFromResolvedPath(launcher);
            expect(before?.realPath).toBe(payload);
            expect(after?.realPath).toBe(payload);
            expect(after?.size).not.toBe(before?.size);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('canonicalizes a symlinked workspace before resolving a relative Cursor profile', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-symlink-profile-'));
        const previousConfig = process.env.CURSOR_CONFIG_DIR;
        try {
            const realWorkspace = join(root, 'data', 'repo');
            const linkParent = join(root, 'work');
            mkdirSync(realWorkspace, { recursive: true });
            mkdirSync(linkParent, { recursive: true });
            const profile = join(root, 'data', 'cursor-profile');
            mkdirSync(profile, { recursive: true });
            const link = join(linkParent, 'repo');
            symlinkSync(realWorkspace, link);
            process.env.CURSOR_CONFIG_DIR = '../cursor-profile';
            expect(getCursorCatalogProfileDir({ cwd: link })).toBe(realpathSync(profile));
        } finally {
            if (previousConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfig;
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('dates a $0-based Unix launcher from the payload beside the invoked symlink', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-symlink-payload-'));
        try {
            const installDir = join(root, 'install');
            const binDir = join(root, 'bin');
            mkdirSync(installDir, { recursive: true });
            mkdirSync(binDir, { recursive: true });
            const launcher = join(installDir, 'cursor-agent');
            writeFileSync(
                launcher,
                '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n'
            );
            writeFileSync(join(installDir, 'node'), 'node');
            writeFileSync(join(installDir, 'index.js'), 'install-payload');
            writeFileSync(join(binDir, 'node'), 'node');
            const invokedPayload = join(binDir, 'index.js');
            writeFileSync(invokedPayload, 'symlink-payload');
            const invoked = join(binDir, 'cursor-agent');
            symlinkSync(launcher, invoked);

            expect(cursorExecutableIdentityFromResolvedPath(invoked)?.realPath).toBe(invokedPayload);

            writeFileSync(invokedPayload, 'symlink-payload-updated');
            expect(cursorExecutableIdentityFromResolvedPath(invoked)?.realPath).toBe(invokedPayload);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('dates a readlink-f-based Unix launcher from the payload beside the symlink TARGET, not the symlink itself', () => {
        // Opposite of the bare-$0 test above: `readlink -f` fully
        // canonicalizes $0, so the launcher runs the payload beside its
        // TARGET directory -- unlike bare $0, which runs beside wherever it
        // was invoked from. Before this fix, readlink -f was classified the
        // same as bare $0 (only the literal word "realpath" was recognized
        // as dereferencing), so this dated the WRONG (symlink-side) payload.
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-readlink-f-payload-'));
        try {
            const installDir = join(root, 'install');
            const binDir = join(root, 'bin');
            mkdirSync(installDir, { recursive: true });
            mkdirSync(binDir, { recursive: true });
            const launcher = join(installDir, 'cursor-agent');
            writeFileSync(
                launcher,
                '#!/bin/sh\nSCRIPT_DIR="$(dirname "$(readlink -f "$0")")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n'
            );
            writeFileSync(join(installDir, 'node'), 'node');
            const installPayload = join(installDir, 'index.js');
            writeFileSync(installPayload, 'install-payload');
            writeFileSync(join(binDir, 'node'), 'node');
            writeFileSync(join(binDir, 'index.js'), 'decoy-symlink-side-payload');
            const invoked = join(binDir, 'cursor-agent');
            symlinkSync(launcher, invoked);

            expect(cursorExecutableIdentityFromResolvedPath(invoked)?.realPath).toBe(installPayload);

            writeFileSync(installPayload, 'install-payload-upgraded');
            expect(cursorExecutableIdentityFromResolvedPath(invoked)?.realPath).toBe(installPayload);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity for a bare-readlink-based Unix launcher invoked through a symlink', () => {
        // Bare `readlink` (no `-f`) resolves only ONE level. For a
        // single-hop symlink this happens to equal the final target (same
        // as readlink -f, the test above), but for a chain it names an
        // INTERMEDIATE path that is itself still a symlink, not the actual
        // payload location. Whether THIS invocation is single-hop or
        // chained cannot be told from the script text alone -- before this
        // fix, bare readlink was classified the same as a truly bare $0
        // (only `realpath`/`readlink -f` were recognized as dereferencing),
        // fingerprinting the payload beside the symlink itself and leaving
        // an upgrade of the real (target-side) payload looking current.
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-unix-readlink-bare-payload-'));
        try {
            const installDir = join(root, 'install');
            const binDir = join(root, 'bin');
            mkdirSync(installDir, { recursive: true });
            mkdirSync(binDir, { recursive: true });
            const launcher = join(installDir, 'cursor-agent');
            writeFileSync(
                launcher,
                '#!/bin/sh\nSCRIPT_DIR="$(dirname "$(readlink "$0")")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n'
            );
            writeFileSync(join(installDir, 'node'), 'node');
            writeFileSync(join(installDir, 'index.js'), 'install-payload');
            writeFileSync(join(binDir, 'node'), 'node');
            writeFileSync(join(binDir, 'index.js'), 'decoy-symlink-side-payload');
            const invoked = join(binDir, 'cursor-agent');
            symlinkSync(launcher, invoked);

            expect(cursorExecutableIdentityFromResolvedPath(invoked)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity when a Windows shim logs a sibling PowerShell command before delegating', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-shim-logged-file-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused sibling launcher\n');
            writeFileSync(join(payloadDir, 'node.exe'), 'node-unused');
            writeFileSync(join(payloadDir, 'index.js'), 'unused-v1');
            writeFileSync(
                shim,
                '@echo off\r\necho powershell -File "%~dp0cursor-agent.ps1" %*\r\ncall "C:\\other\\agent.cmd" %*\r\n'
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity when a Windows shim only mentions a sibling launcher in a REM comment', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-shim-rem-file-'));
        try {
            const shim = join(root, 'agent.cmd');
            const payloadDir = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(payloadDir, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused sibling launcher\n');
            writeFileSync(join(payloadDir, 'node.exe'), 'node-unused');
            writeFileSync(join(payloadDir, 'index.js'), 'unused-v1');
            writeFileSync(
                shim,
                '@echo off\r\nREM powershell -File "%~dp0cursor-agent.ps1" %*\r\ncall "C:\\other\\agent.cmd" %*\r\n'
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('refuses identity for a launcher shim whose payload cannot be verified', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-shim-missing-'));
        try {
            const shim = join(root, 'agent.cmd');
            writeFileSync(shim, '@echo off\r\n');
            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('does not date a custom shim from an unused adjacent Cursor install', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-custom-shim-'));
        const other = mkdtempSync(join(tmpdir(), 'hapi-cursor-real-install-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');
            writeFileSync(shim, `@echo off\r\ncall "${join(other, 'agent.cmd')}" %*\r\n`);

            const otherPayload = join(other, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(join(other, 'cursor-agent.ps1'), '# official\n');
            writeFileSync(join(other, 'agent.cmd'), '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n');
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();

            writeFileSync(join(otherPayload, 'index.js'), 'real-v2');
            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
    });

    test('refuses identity when a shim invokes another install PowerShell launcher', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-external-ps1-'));
        const other = mkdtempSync(join(tmpdir(), 'hapi-cursor-external-real-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused adjacent launcher\n');
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');

            const otherPs1 = join(other, 'cursor-agent.ps1');
            const otherPayload = join(other, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(otherPs1, '# real launcher\n');
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');
            writeFileSync(shim, `@echo off\r\npowershell -File "${otherPs1}" %*\r\n`);

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();

            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v2');
            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
    });

    test('refuses identity when a shim uses a cwd-relative PowerShell target', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-cwd-relative-ps1-'));
        const cwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-invoke-cwd-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused sibling launcher\n');
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');

            const cwdPayload = join(cwd, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(cwdPayload, { recursive: true });
            writeFileSync(join(cwd, 'cursor-agent.ps1'), '# cwd launcher\n');
            writeFileSync(join(cwdPayload, 'node.exe'), 'node-cwd');
            writeFileSync(join(cwdPayload, 'index.js'), 'cwd-v1');
            writeFileSync(shim, '@echo off\r\npowershell -File cursor-agent.ps1 %*\r\n');

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(cwd, { recursive: true, force: true });
        }
    });

    test('refuses identity when SCRIPT_DIR points at another Cursor install', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-script-dir-'));
        const other = mkdtempSync(join(tmpdir(), 'hapi-cursor-script-dir-real-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused sibling launcher\n');
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');

            const otherPayload = join(other, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(join(other, 'cursor-agent.ps1'), '# real launcher\n');
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');
            writeFileSync(
                shim,
                `@echo off\r\nset "SCRIPT_DIR=${other}"\r\npowershell -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n`
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
    });

    test('refuses identity when SCRIPT_DIR is overridden by a conditional set', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-script-dir-if-'));
        const other = mkdtempSync(join(tmpdir(), 'hapi-cursor-script-dir-if-real-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(root, 'cursor-agent.ps1'), '# unused sibling launcher\n');
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');

            const otherPayload = join(other, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(join(other, 'cursor-agent.ps1'), '# real launcher\n');
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');
            writeFileSync(
                shim,
                `@echo off\r\nset "SCRIPT_DIR=%~dp0"\r\nif defined HAPI_CURSOR_OVERRIDE set "SCRIPT_DIR=${other}"\r\npowershell -File "%SCRIPT_DIR%\\cursor-agent.ps1" %*\r\n`
            );

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
    });

    test('refuses identity when a sibling PowerShell launcher delegates to another install', () => {
        const root = mkdtempSync(join(tmpdir(), 'hapi-cursor-ps1-delegate-'));
        const other = mkdtempSync(join(tmpdir(), 'hapi-cursor-ps1-real-'));
        try {
            const shim = join(root, 'agent.cmd');
            const unusedPayload = join(root, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(unusedPayload, { recursive: true });
            writeFileSync(join(unusedPayload, 'node.exe'), 'node-unused');
            writeFileSync(join(unusedPayload, 'index.js'), 'unused-v1');
            writeFileSync(
                join(root, 'cursor-agent.ps1'),
                `& '${join(other, 'cursor-agent.ps1')}' @args\n`
            );
            writeFileSync(
                shim,
                '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n'
            );

            const otherPayload = join(other, 'versions', '2026.01.01-aaaaaaa');
            mkdirSync(otherPayload, { recursive: true });
            writeFileSync(join(otherPayload, 'node.exe'), 'node-real');
            writeFileSync(join(otherPayload, 'index.js'), 'real-v1');
            writeFileSync(join(other, 'cursor-agent.ps1'), '# real launcher\n');

            expect(cursorExecutableIdentityFromResolvedPath(shim)).toBeNull();
        } finally {
            rmSync(root, { recursive: true, force: true });
            rmSync(other, { recursive: true, force: true });
        }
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

    test('gives up acquiring a genuinely held lock well under a second, not the old multi-second budget', () => {
        // The lock-acquire retry loop used to sleep via Atomics.wait, which
        // blocks this process's ENTIRE event loop (every session, every RPC)
        // for however long it waits -- not just this write's own call stack.
        // A held (not stale) lock used to let the loop burn up to 2s of real
        // wall-clock, frozen time before giving up. Externally holding the
        // SAME lock file (fresh mtime, well inside the stale window) forces
        // this write down the full retry-then-give-up path.
        const path = join(testHapiHome, 'cache', 'cursor-models.json');
        const lockPath = `${path}.lock`;
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true });
        writeFileSync(path, '', { flag: 'a' });
        const release = lockfile.lockSync(path, {
            realpath: false,
            lockfilePath: lockPath,
            stale: 10_000,
            update: 5_000,
            retries: 0
        });
        try {
            const start = Date.now();
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=true]'
            });
            const elapsedMs = Date.now() - start;

            expect(elapsedMs).toBeLessThan(1_000);
            // Lock genuinely never acquired -- write was correctly dropped,
            // not silently partially applied under the externally-held lock.
            expect(readSharedCursorModelsCache()?.currentModelId).not.toBe('composer-2.5[fast=true]');
        } finally {
            release();
        }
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
