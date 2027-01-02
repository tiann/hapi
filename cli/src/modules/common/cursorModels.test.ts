import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { setCursorAcpModelsSnapshot } from '@/cursor/utils/cursorAcpModelsBridge'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'

// Isolate the on-disk cursor-models cache to this file's own HAPI_HOME so
// parallel vitest workers don't race on the shared $HAPI_HOME/cache path
// (see heavygee/hapi#101).
const previousHapiHome = process.env.HAPI_HOME
const testHapiHome = mkdtempSync(join(tmpdir(), 'hapi-cursor-models-'))
process.env.HAPI_HOME = testHapiHome

// Remove the per-file temp root after the suite so runs don't leak dirs into
// the system temp dir (afterEach only clears the cache file inside it).
afterAll(() => {
    if (previousHapiHome === undefined) delete process.env.HAPI_HOME
    else process.env.HAPI_HOME = previousHapiHome
    rmSync(testHapiHome, { recursive: true, force: true })
})

const { spawnMock } = vi.hoisted(() => ({
    spawnMock: vi.fn()
}));

vi.mock('cross-spawn', () => ({
    default: spawnMock
}));

vi.mock('@/agent/backends/acp/agentCliGuard', () => ({
    isAgentAcpTransportActive: vi.fn(() => false),
    _resetAgentCliGuardForTests: vi.fn()
}));

const acpProbeMock = vi.hoisted(() => ({
    runCursorAcpModelProbe: vi.fn()
}));

vi.mock('./cursorAcpModelProbe', () => ({
    runCursorAcpModelProbe: acpProbeMock.runCursorAcpModelProbe,
    cursorProbeResponseHasWireCatalog: (response: { success?: boolean; availableModels?: Array<{ modelId: string }> }) =>
        response.success === true
        && (response.availableModels ?? []).some((model) => {
            const id = model.modelId.trim();
            if (!id || id === 'auto' || id === 'default') return false;
            if (id === 'default[]' || id.includes('[')) return true;
            return !/(?:-extra-high-fast|-extra-high|-xhigh-fast|-xhigh|-high-fast|-high|-medium-fast|-medium|-low-fast|-low|-none-fast|-none|-thinking-high-fast|-thinking-high|-thinking|-fast)$/.test(id);
        })
}));

import { isAgentAcpTransportActive } from '@/agent/backends/acp/agentCliGuard';
import {
    captureCursorCatalogOriginIdentity,
    currentCursorSelector,
    currentResolvedCursorPath,
    getCursorCatalogProfileDir,
    getResolvedCursorExecutableIdentity,
    readSharedCursorModelsCache,
    readSharedCursorModelsCacheEnvelope,
    snapshotLiveCatalogCapture,
    writeSharedCursorModelsCache,
    _resetSharedCursorModelsCacheForTests,
    _setCursorCatalogCaptureCapturedAtForTests,
    _setOnBeforeSharedCursorModelsCacheRenameForTests,
    _setOnSharedCursorModelsCacheReadForTests
} from './cursorModelsSharedCache';
import {
    _clearInMemoryCursorModelsCacheForTests,
    _resetCursorModelsCacheForTests,
    buildCursorModelsSeedPayload,
    listCursorModels,
    parseCursorModelsOutput,
    seedCursorModelsCache
} from './cursorModels';
import { _resetAgentCliSpawnLeaseForTests } from '@hapi/protocol/agentCliSpawnLease';

function cursorAgentIdentityPath(agentPath: string): string {
    if (process.platform !== 'win32') {
        return join(agentPath, '..', 'index.js')
    }
    return join(agentPath, '..', 'versions', '2026.01.01-aaaaaaa', 'index.js')
}

function installFakeCursorAgent(): { path: string; restore: () => void } {
    const binDir = mkdtempSync(join(tmpdir(), 'hapi-fake-cursor-agent-models-'))
    const windows = process.platform === 'win32'
    const pathExtCmd = windows
        ? ((process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
            .split(';')
            .map((entry) => entry.trim())
            .find((entry) => entry.toLowerCase() === '.cmd') ?? '.cmd')
        : ''
    const path = join(binDir, windows ? `agent${pathExtCmd}` : 'agent')
    writeFileSync(path, windows ? '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n' : '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n')
    if (!windows) {
        chmodSync(path, 0o755)
        writeFileSync(join(binDir, 'node'), 'node')
        writeFileSync(join(binDir, 'index.js'), 'v1')
    } else {
        writeFileSync(join(binDir, 'cursor-agent.ps1'), [
            '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
            'if (Test-Path "$scriptPath\\node.exe") {',
            '    & "$scriptPath\\node.exe" "$scriptPath\\index.js" $args',
            '    exit $LASTEXITCODE',
            '}',
            '$versionDir = Get-ChildItem -Path "$scriptPath\\versions" -Directory',
            '$nodePath = "$scriptPath\\versions\\$versionName\\node.exe"',
            '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
            ''
        ].join('\n'))
        const payloadDir = join(binDir, 'versions', '2026.01.01-aaaaaaa')
        mkdirSync(payloadDir, { recursive: true })
        writeFileSync(join(payloadDir, 'node.exe'), 'node')
        writeFileSync(join(payloadDir, 'index.js'), 'v1')
    }
    const previousPath = process.env.PATH
    process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
    return {
        path,
        restore: () => {
            if (previousPath === undefined) delete process.env.PATH
            else process.env.PATH = previousPath
            rmSync(binDir, { recursive: true, force: true })
        }
    }
}

afterEach(() => {
    _resetCursorModelsCacheForTests()
    _resetSharedCursorModelsCacheForTests()
    _resetAgentCliSpawnLeaseForTests(testHapiHome)
    setCursorAcpModelsSnapshot(null)
    vi.mocked(isAgentAcpTransportActive).mockReturnValue(false)
    spawnMock.mockReset()
    acpProbeMock.runCursorAcpModelProbe.mockReset()
    _setOnSharedCursorModelsCacheReadForTests(null)
    _setOnBeforeSharedCursorModelsCacheRenameForTests(null)
})

describe('buildCursorModelsSeedPayload', () => {
    test('inherits cliModelSkus from shared cache when ACP snapshot has none', () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' },
                { modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }
            ]
        })

        const seeded = buildCursorModelsSeedPayload(
            {
                availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
            },
            readSharedCursorModelsCache()
        )

        expect(seeded.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-medium',
            'gpt-5.5-high'
        ])
    })

    test('drops SKUs whose family is absent from the new ACP snapshot and not in persisted live-discovery bases', () => {
        // This drop is only correct for a genuinely retired family. A family
        // the live probe discovered earlier is NOT dropped the same way --
        // see 'keeps a live-discovered family across a reseed' below
        // (tiann/hapi#3107) -- because it is passed as extraFamilyBases here.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                { modelId: 'retired-family[fast=false]', name: 'retired-family' }
            ],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'retired-family', name: 'Retired Family' }
            ]
        })

        const seeded = buildCursorModelsSeedPayload(
            {
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            },
            readSharedCursorModelsCache()
        )

        expect(seeded.cliModelSkus?.map((row) => row.modelId)).toEqual(['composer-2.5'])
    })

    test('keeps a live-discovered family across a reseed that does not mention it (tiann/hapi#3107)', () => {
        // Cycle 1: a live probe confirmed grok-5 and it got persisted,
        // tracked in the envelope's own liveDiscoveredFamilyBases -- this
        // mirrors what writeSharedCursorModelsCache does during normal
        // enrichment, exercised directly here to isolate the seed path.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { extraFamilyBases: ['grok-5'] })
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5'])

        // Cycle 2: a fresh ACP session reseeds. Its own snapshot has never
        // heard of grok-5 -- the same shape as a genuinely retired family --
        // but the persisted liveDiscoveredFamilyBases distinguishes it.
        const sharedEnvelope = readSharedCursorModelsCacheEnvelope()
        const seeded = buildCursorModelsSeedPayload(
            {
                availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
            },
            sharedEnvelope?.response ?? null,
            sharedEnvelope?.liveDiscoveredFamilyBases ?? []
        )
        expect(seeded.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5')

        seedCursorModelsCache(seeded, undefined, sharedEnvelope?.liveDiscoveredFamilyBases ?? [])
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5')
    })
})

describe('parseCursorModelsOutput', () => {
    test('parses Cursor agent model list output', () => {
        const result = parseCursorModelsOutput(`
Available models

auto - Auto
composer-2.5 - Composer 2.5 (current)
composer-2.5-fast - Composer 2.5 Fast (default)
gpt-5.5-high-fast - GPT-5.5 High Fast

Tip: use --model <id> (or /model <id> in interactive mode) to switch.
`)

        expect(result).toEqual({
            availableModels: [
                { modelId: 'auto', name: 'Auto' },
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'composer-2.5-fast', name: 'Composer 2.5 Fast' },
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' },
            ],
            currentModelId: 'composer-2.5'
        })
    })

    test('uses default as current when Cursor output has no current marker', () => {
        const result = parseCursorModelsOutput(`
Available models
composer-2.5-fast - Composer 2.5 Fast (default)
composer-2.5 - Composer 2.5
`)

        expect(result.currentModelId).toBe('composer-2.5-fast')
    })
})

describe('listCursorModels', () => {
    let fakeAgent: { path: string; restore: () => void } | null = null

    beforeEach(() => {
        // CI has no Cursor install. The probe now refuses to spawn a bare
        // `agent`, so list-models tests need a resolvable binary on PATH.
        fakeAgent = installFakeCursorAgent()
    })

    afterEach(() => {
        fakeAgent?.restore()
        fakeAgent = null
    })

    test('does not spawn agent --list-models while ACP transport is active', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })

        const result = await listCursorModels()

        expect(result).toEqual({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('returns empty list while ACP is active but no snapshot is seeded yet', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)

        const result = await listCursorModels()

        expect(result).toEqual({
            success: true,
            availableModels: [],
            currentModelId: null
        })
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('prefers shared on-disk cache over stale in-memory cache while ACP lock is active', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        seedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'stale-cli-sku' }],
            currentModelId: 'stale-cli-sku'
        })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })

        const result = await listCursorModels()

        expect(result.availableModels).toEqual([
            { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }
        ])
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('reads shared on-disk cache while ACP lock is active in another process', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })

        const result = await listCursorModels()

        expect(result.availableModels).toEqual([
            { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }
        ])
        expect(spawnMock).not.toHaveBeenCalled()
        expect(readSharedCursorModelsCache()?.currentModelId).toBe('composer-2.5[fast=true]')
    })

    test('unions partial response cliModelSkus with fuller shared cache while lock is active', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' },
                { modelId: 'gpt-5.5-low', name: 'GPT-5.5 1M Low' }
            ]
        } as never)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' },
                { modelId: 'gpt-5.5-low', name: 'GPT-5.5 1M Low' },
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' },
                { modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }
            ]
        })

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-high-fast',
            'gpt-5.5-low',
            'gpt-5.5-medium',
            'gpt-5.5-high'
        ])
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('enriches bare ACP snapshot with base cliModelSkus only (#1129)', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot({
            availableModels: [
                { modelId: 'composer-2.5', name: 'composer-2.5' },
                { modelId: 'gpt-5.5', name: 'gpt-5.5' }
            ],
            currentModelId: 'default'
        })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5', name: 'composer-2.5' },
                { modelId: 'gpt-5.5', name: 'gpt-5.5' }
            ],
            currentModelId: 'default',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'composer-2.5-fast', name: 'Composer 2.5 Fast' },
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' }
            ]
        })

        const result = await listCursorModels()

        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5',
            'gpt-5.5'
        ])
        // Bare catalogs cannot apply effort/speed SKUs — keep base rows only.
        expect(result.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'composer-2.5'
        ])
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('attaches variant cliModelSkus to parameterized bare base catalogs (#1818)', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        const bareCatalog = [
            { modelId: 'composer-2.5', name: 'Composer 2.5' },
            { modelId: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
            { modelId: 'grok-4.6', name: 'Cursor Grok 4.6' }
        ]
        setCursorAcpModelsSnapshot({
            availableModels: bareCatalog,
            currentModelId: 'composer-2.5',
            parameterized: true
        })
        writeSharedCursorModelsCache({
            success: true,
            parameterized: true,
            availableModels: bareCatalog,
            currentModelId: 'composer-2.5',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' },
                { modelId: 'composer-2.5-fast', name: 'Composer 2.5 Fast' },
                { modelId: 'claude-opus-4-8-low', name: 'Claude Opus 4.8 Low' },
                { modelId: 'cursor-grok-4.6-high', name: 'Cursor Grok 4.6' }
            ]
        })

        const result = await listCursorModels()

        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5',
            'claude-opus-4-8',
            'grok-4.6'
        ])
        // Parameterized ACP sessions apply fast/effort over config options, so the
        // spawn-safe variant skus stay attached to their bare base rows — including
        // CLI skus that keep Cursor's legacy `cursor-` family prefix.
        expect(result.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'composer-2.5',
            'composer-2.5-fast',
            'claude-opus-4-8-low',
            'cursor-grok-4.6-high'
        ])
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('enriches live ACP snapshot with fuller shared cliModelSkus while lock is active', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-high-fast', name: 'GPT-5.5 High Fast' },
                { modelId: 'gpt-5.5-low', name: 'GPT-5.5 1M Low' },
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' },
                { modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }
            ]
        })

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-high-fast',
            'gpt-5.5-low',
            'gpt-5.5-medium',
            'gpt-5.5-high'
        ])
        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('rewrites a relative PATH entry against the trusted resolve cwd before spawning the --list-models probe', async () => {
        const runnerRoot = mkdtempSync(join(tmpdir(), 'hapi-list-models-trusted-'))
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD
        const previousPath = process.env.PATH
        try {
            process.env.HAPI_CURSOR_RESOLVE_CWD = runnerRoot
            process.env.PATH = `relative-bin${delimiter}${previousPath ?? ''}`
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: false,
                error: 'no wires'
            })

            spawnMock.mockImplementation(() => ({
                stdout: { on: vi.fn() },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0)
                    }
                }),
                kill: vi.fn()
            }))

            await listCursorModels()

            const options = spawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> }
            expect(options?.env?.PATH?.split(delimiter)[0]).toBe(join(runnerRoot, 'relative-bin'))
        } finally {
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd
            if (previousPath === undefined) delete process.env.PATH
            else process.env.PATH = previousPath
            rmSync(runnerRoot, { recursive: true, force: true })
        }
    })

    test('unions shared partial cliModelSkus with probe results when lock is inactive', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' }
            ]
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from(
                            'gpt-5.5-high-fast - GPT-5.5 High Fast\n'
                            + 'gpt-5.5-high - GPT-5.5 High\n'
                        ));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(result.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-medium',
            'gpt-5.5-high-fast',
            'gpt-5.5-high'
        ]);
        expect(spawnMock).toHaveBeenCalled();
        // Enrichment discovered while idle must survive onto disk. Otherwise a
        // later request under the ACP lease reads the partial shared catalog,
        // skips the probe, and the picker loses the newly found variants.
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-medium',
            'gpt-5.5-high-fast',
            'gpt-5.5-high'
        ]);
    });

    test('merges a successful CLI probe into the last-good disk catalog fallback when the ACP refresh fails', async () => {
        // Regression relative to the merge base, which always ran
        // enrichCursorModelsWithCliSkus on this exact read path
        // (listCursorModelsWhileAcpActive's readSharedCursorModelsCache
        // branch). This PR's rewrite (identity-gated via
        // sharedEnvelopeMatchesProfile) returned the disk envelope
        // unchanged when it matched, discarding a probe result that had
        // already run and discovered a new variant just a few lines above.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        // Older than CACHED_CATALOG_MAX_AGE_MS (24h): isEnvelopeTrusted
        // returns false purely on age, so this skips the EARLIER
        // envelopeTrusted-gated return (applyInMemoryCache, which already
        // correctly merges) and reaches the code under test instead --
        // sharedEnvelopeMatchesProfile's own profile+selector(+fingerprint)
        // check does not look at age at all.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, {
            capture: {
                capturedAt: Date.now() - 25 * 60 * 60 * 1000,
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            }
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('gpt-5.5-high - GPT-5.5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high')
        expect(result.availableModels?.map((row) => row.modelId)).toEqual(['gpt-5.5[fast=false]'])
        expect(result.currentModelId).toBe('gpt-5.5[fast=false]')
        // Persisted, not just returned to this one call: a later read that
        // cannot re-probe (ACP active, lease blocks it) must still see this
        // discovery from disk rather than losing it back to the stale
        // pre-probe envelope.
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high')
    })

    test('keeps a newly confirmed family (not just a variant of an existing one) in the last-good catalog fallback', async () => {
        // The sibling test above covers a variant of a family the last-good
        // envelope's own ACP rows already know about (gpt-5.5), which
        // attachCliSkusToResponse accepts via modelId === base or
        // applyableBases alone. A genuinely NEW family's variant (no ACP
        // wire for it at all) only passes attachCliSkusToResponse's third
        // clause -- liveDiscoveredBases, gated on response.parameterized --
        // so passing only the envelope's PREVIOUSLY PERSISTED
        // liveDiscoveredFamilyBases (not bases this probe itself just
        // confirmed) silently dropped it.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]',
            parameterized: true
        }, {
            capture: {
                capturedAt: Date.now() - 25 * 60 * 60 * 1000,
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            }
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5-high - Grok 5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5-high')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5-high')
    })

    test('keeps a last-good fallback discovery visible to a SUBSEQUENT ACP-active read that cannot re-probe', async () => {
        // The dimension the two tests above do not vary: both only checked
        // the response from the SAME call that ran the probe. The actual
        // defect was end-to-end survival -- a second, later read (ACP now
        // active, lease blocks another CLI probe) reading the envelope
        // fresh from disk, not this call's own in-memory return value.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, {
            capture: {
                capturedAt: Date.now() - 25 * 60 * 60 * 1000,
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            }
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('gpt-5.5-high - GPT-5.5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        await listCursorModels()

        // ACP now active; clear only the in-memory warm cache (not the disk
        // envelope) to simulate a later read with no warm entry of its own
        // -- it must still see the discovery from disk, not the pre-probe
        // envelope.
        _clearInMemoryCursorModelsCacheForTests()
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)

        const second = await listCursorModels()

        expect(second.cliModelSkus?.map((row) => row.modelId)).toContain('gpt-5.5-high')
    })

    test('does not attribute a post-upgrade probe result to the pre-upgrade envelope in the last-good fallback', async () => {
        // Dimension none of the siblings above vary: whether the probe's
        // CURRENTLY ambient executable still matches the fallback envelope's
        // own recorded identity. sharedEnvelopeMatchesProfile checks
        // profile+selector+resolvedPath only -- all three stay the same
        // across an in-place upgrade (same path, same override), so without
        // this check the probe's post-upgrade discovery would be merged AND
        // persisted under the pre-upgrade envelope's stamp.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, {
            capture: {
                capturedAt: Date.now() - 25 * 60 * 60 * 1000,
                cursorExecutable: origin,
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            }
        })

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('gpt-5.5-high - GPT-5.5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(origin)
    })

    test('does not attribute a probe to the pre-upgrade envelope when the executable rolls back before the probe exits', async () => {
        // Dimension the sibling test above does not vary: there, the
        // upgrade is still in place when the identity check runs, so
        // checking AMBIENT identity at that moment would also (by luck)
        // catch it. Here the upgrade happens before the probe starts (so
        // the probe genuinely runs against the upgraded binary) and rolls
        // BACK to the original before the probe resolves -- an ambient
        // check at response time would see "origin" again and wrongly
        // match the envelope, merging and persisting the upgraded
        // executable's discovery under the pre-upgrade stamp. Comparing
        // against `capture` (pinned before either probe awaits, not
        // re-resolved after) is immune to this because capture already
        // reflects "upgraded" by the time the CLI probe is invoked.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()
        const identityPath = cursorAgentIdentityPath(fakeAgent!.path)
        const backupPath = `${identityPath}.orig-backup`
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, {
            capture: {
                capturedAt: Date.now() - 25 * 60 * 60 * 1000,
                cursorExecutable: origin,
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            }
        })

        // Upgrade BEFORE listCursorModels() runs, so `capture` (snapshotted
        // at this call's own start) reflects the upgraded identity. Swaps
        // the original payload aside via rename rather than overwriting it,
        // so "rolling back" later can rename it back -- a byte-for-byte
        // restoration (same inode, same mtime) rather than a fresh write
        // that would get a new mtime and never truly match `origin` again.
        renameSync(identityPath, backupPath)
        writeFileSync(
            identityPath,
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        let releaseListModels: (() => void) | undefined
        const listModelsHeld = new Promise<void>((resolve) => {
            releaseListModels = resolve
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('gpt-5.5-high - GPT-5.5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    void listModelsHeld.then(() => handler(0))
                }
            }),
            kill: vi.fn()
        }))

        const resultPromise = listCursorModels()
        await vi.waitFor(() => {
            expect(spawnMock).toHaveBeenCalled()
        })

        // Roll back to the original executable WHILE the probe is still in
        // flight -- before it resolves. Rename, not rewrite: restores the
        // exact original file (same inode, same mtime), not a fresh write
        // of identical bytes that would get a new mtime and never truly
        // match `origin` again.
        rmSync(identityPath)
        renameSync(backupPath, identityPath)
        expect(getResolvedCursorExecutableIdentity()).toEqual(origin)

        releaseListModels?.()
        const result = await resultPromise

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(origin)
    })

    test('keeps a family the live probe discovers that the ACP snapshot does not have yet', async () => {
        // Cursor added grok-5 after this catalog was captured -- the ACP
        // snapshot's own wires only know about gpt-5.5. A live probe (same
        // resolved executable, idle enrichment, never the spawn path)
        // confirms grok-5 is available right now; that must not be dropped
        // just because the stale ACP wires never heard of it.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: []
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5 - Grok 5\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        // The in-memory response alone is not the claim: a later picker
        // request (or a resumed process) reads the persisted on-disk
        // envelope. If the write path drops the family right back out, only
        // this one in-memory response would ever have shown it.
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
    });

    test('records CLI confirmation for a family the ACP snapshot ALSO already lists', async () => {
        // Before this fix, liveDiscoveredFamilyBases only recorded a family
        // when wires did NOT already have it -- a family confirmed by BOTH
        // sources today left no persisted evidence of its own CLI
        // confirmation. If a LATER ACP reseed drops that same family while
        // CLI probing is blocked (the #3107 shape), that reseed has nothing
        // to retain it by, even though the CLI confirmed it as recently as
        // this cycle.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: []
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('gpt-5.5 - GPT 5.5\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();

        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toContain('gpt-5.5');
    });

    test('drops a variant-shaped SKU for a newly discovered family when the catalog is not parameterized', async () => {
        // Bare-only, non-parameterized catalogs keep base rows only -- that
        // rule applies to a live-discovered family's variant SKUs exactly
        // the same way it already applies to the ACP snapshot's own
        // families (response.parameterized is not set here). The bare
        // "grok-5" row is still kept unconditionally; only the "-high"
        // variant, which the ACP apply path cannot express, is dropped.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: []
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5 - Grok 5\ngrok-5-high - Grok 5 High\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        expect(result.cliModelSkus?.map((row) => row.modelId)).not.toContain('grok-5-high');
    });

    test('keeps a variant-only discovered family on a parameterized catalog', async () => {
        // The probe's only row for grok-5 here is the "-high" variant --
        // there is no bare "grok-5" line at all. liveDiscoveredBases must be
        // computed with the CLI-slug base id (which strips "-high"), not the
        // ACP wire base id (which only strips "[...]" and would leave this
        // slug untouched); otherwise the live-discovered base never matches
        // its own SKU and a parameterized catalog's variant is dropped even
        // though the apply path can express it.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [],
            parameterized: true
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5-high - Grok 5 High\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5-high');
    });

    test('keeps idle-discovered SKUs after the ACP lease becomes active', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [
                { modelId: 'gpt-5.5-medium', name: 'GPT-5.5 1M' }
            ]
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from(
                            'gpt-5.5-high-fast - GPT-5.5 High Fast\n'
                            + 'gpt-5.5-high - GPT-5.5 High\n'
                        ));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true);

        const locked = await listCursorModels();
        expect(locked.cliModelSkus?.map((row) => row.modelId)).toEqual([
            'gpt-5.5-medium',
            'gpt-5.5-high-fast',
            'gpt-5.5-high'
        ]);
        expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    test('keeps a confirmed family when the ACP-active warm fallback re-filters the same in-memory response', async () => {
        // First cycle (ACP inactive): a live --list-models probe confirms
        // grok-5-high even though the ACP wire catalog never advertised it
        // (grok-5-high, not bare grok-5 -- cursorCliSkuBaseId strips the
        // -high suffix, so modelId !== base and the match can only succeed
        // through the liveDiscoveredBases-aware branch, not the bare-id
        // shortcut).
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            parameterized: true
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5-high - Grok 5 High\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const first = await listCursorModels()
        expect(first.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5-high')

        // Second cycle: ACP now active, with no snapshot of its own and a
        // disk envelope that now belongs to a DIFFERENT profile -- neither
        // the ACP-snapshot branch nor the shared-envelope branch applies,
        // forcing the warm IN-MEMORY fallback (cache.expiresAt > Date.now())
        // populated by the first cycle above to serve this request.
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        })

        const second = await listCursorModels()

        expect(second.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5-high')
    })

    test('does not reuse the ACP-active warm fallback once the selector changes while the executable stays unverifiable', async () => {
        // Mirrors the idle-path fix for the same identity-unverifiable
        // selector-swap scenario, but exercises listCursorModelsWhileAcpActive's
        // OWN warm fallback -- a separate function with its own
        // cache.expiresAt branch that (before this fix) had no identity
        // check of any kind, not even the profile/selector/resolvedPath
        // check the disk-envelope branch right above it already had.
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-active-selector-switch-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.currentModelId).toBe('composer-2.5[fast=false]')

        // ACP active now, no snapshot, and the disk envelope belongs to a
        // DIFFERENT profile -- neither the ACP-snapshot branch nor the
        // shared-envelope-matches-this-profile branch applies, forcing the
        // warm in-memory fallback populated by the first call above.
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'unrelated-model', name: 'Unrelated' }],
            currentModelId: 'unrelated-model'
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        })

        const previousCursorPath = process.env.HAPI_CURSOR_PATH
        try {
            // A second, also-unverifiable, also-opaque wrapper at a
            // DIFFERENT location -- the one ambient signal left that the
            // install changed.
            process.env.HAPI_CURSOR_PATH = join(binDir, 'a-different-wrapper')

            const second = await listCursorModels()

            // Before this fix, the warm fallback had no check at all and
            // would still return the FIRST wrapper's composer-2.5 response.
            expect(second.availableModels ?? []).toEqual([])
            expect(second.currentModelId ?? null).toBeNull()
        } finally {
            if (previousCursorPath === undefined) delete process.env.HAPI_CURSOR_PATH
            else process.env.HAPI_CURSOR_PATH = previousCursorPath
        }
    })

    test('does not serve pre-upgrade CLI confirmations from the shared envelope during ACP activity', async () => {
        // sharedEnvelopeMatchesProfile alone checks profile+selector+
        // resolvedPath -- all three stay the SAME across an in-place
        // upgrade of a VERIFIABLE executable (same path, same selector, same
        // resolvedPath, only the underlying payload/fingerprint changes).
        // Before this fix, that meant an upgrade mid-ACP-session still read
        // as a match, serving CLI confirmations captured from the
        // pre-upgrade payload.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [{ modelId: 'composer-2.5-high', name: 'Composer 2.5 High' }]
        })
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(origin)

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('composer-2.5-high')
    })

    test('serves the last-good ACP wire rows as a read-only fallback when ACP is active but the on-disk fingerprint has moved', async () => {
        // Dimension the sibling test above does not vary: that one asserts
        // cliModelSkus must NOT survive a fingerprint mismatch -- a CLI
        // confirmation needs a FRESH probe's own say-so, which this process
        // cannot get while ACP blocks one. This one asserts the BASE wire
        // rows (availableModels/currentModelId) MUST survive it when ACP is
        // genuinely active elsewhere: otherwise a connected session's own
        // catalog goes empty for this (machine-scoped, no in-process
        // snapshot) caller for the entire upgrade window, even though that
        // session is still using exactly this catalog right now.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [{ modelId: 'composer-2.5-high', name: 'Composer 2.5 High' }]
        })

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        expect(getResolvedCursorExecutableIdentity()).not.toEqual(origin)

        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)

        const result = await listCursorModels()

        expect(result.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=false]'])
        expect(result.currentModelId).toBe('composer-2.5[fast=false]')
        expect(result.cliModelSkus ?? []).toEqual([])
    })

    test('does not reuse the ACP-active warm fallback once a verifiable executable is upgraded in place', async () => {
        // Same warm-fallback branch as the unverifiable-selector-swap test
        // above (cacheEntryMatchesAmbientIdentity), but for a VERIFIABLE
        // executable: an in-place upgrade leaves cursorSelector and
        // resolvedPath unchanged (same path, same override), so without a
        // fingerprint stored on the CacheEntry itself, this warm fallback
        // could not tell the upgrade happened and would keep serving the
        // pre-upgrade entry until it expires.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.currentModelId).toBe('composer-2.5[fast=false]')

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        // ACP active now, no snapshot, and the disk envelope belongs to a
        // DIFFERENT profile -- neither the ACP-snapshot branch nor the
        // shared-envelope-matches-this-profile branch applies, forcing the
        // warm in-memory fallback populated by the first call above.
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot(null)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'unrelated-model', name: 'Unrelated' }],
            currentModelId: 'unrelated-model'
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        })

        const second = await listCursorModels()

        expect(second.currentModelId).not.toBe('composer-2.5[fast=false]')
    })

    test('does not erase a previously confirmed live-discovered family on an ACP-active catalog read', async () => {
        // grok-5 has no ACP wire at all -- it was confirmed only by an
        // earlier live probe, under the same executable this read will
        // re-resolve. ACP being active means THIS read skips the probe
        // (isAgentAcpTransportActive is true throughout this test), so it
        // supplies no fresh family bases of its own.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, { extraFamilyBases: ['grok-5'] })
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5'])

        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        })

        await listCursorModels()

        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5')
    });

    test('does not erase a previously confirmed live-discovered family when the executable identity is unverifiable on both sides', async () => {
        // No fake Cursor agent on PATH for this test -- getResolvedCursorExecutableIdentity()
        // returns null, a legitimate "cannot fingerprint this launcher"
        // state, not an error. Before the fix, the identity-match gate
        // always returned false whenever either side's executable was
        // null, so liveDiscoveredFamilyBases got dropped on every read for
        // this whole launcher class, reopening #3107 for it specifically.
        //
        // PATH is blanked, not just the test's own fakeAgent uninstalled:
        // resolveCursorLaunchCommand can still resolve a REAL ambient
        // binary on a dev machine's own PATH (opaque to fingerprinting, but
        // not null at the resolvedPath level) -- "unverifiable on both
        // sides" must hold deterministically, not by accident of whatever
        // happens to be installed on the host running this test.
        fakeAgent?.restore()
        fakeAgent = null
        const previousPath = process.env.PATH
        process.env.PATH = ''
        try {
            expect(getResolvedCursorExecutableIdentity()).toBeNull()

            const profile = getCursorCatalogProfileDir()
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
                cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: profile },
                extraFamilyBases: ['grok-5']
            })
            expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5'])

            vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
            setCursorAcpModelsSnapshot({
                availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
            })

            const result = await listCursorModels()

            expect(result.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5')
        } finally {
            if (previousPath === undefined) delete process.env.PATH
            else process.env.PATH = previousPath
        }
    });

    test('does not let SKU enrichment overwrite a newer catalog published during the probe', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' }
            ]
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => {
                        writeSharedCursorModelsCache({
                            success: true,
                            availableModels: [
                                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                                { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                            ],
                            currentModelId: 'gpt-5.6[fast=false]'
                        })
                        handler(0)
                    }, 20)
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();

        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]',
            'gpt-5.6[fast=false]'
        ]);
    });

    test('does not let SKU enrichment overwrite a catalog published between cache reads', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' }
            ]
        })
        let published = false
        _setOnSharedCursorModelsCacheReadForTests(() => {
            if (published) {
                return
            }
            published = true
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                    { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                ],
                currentModelId: 'gpt-5.6[fast=false]'
            })
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();

        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]',
            'gpt-5.6[fast=false]'
        ]);
    });

    test('does not serve a stale warm response whose revision was stamped from a rejected write', async () => {
        // rememberInMemoryCacheEnvelope used to copy capturedAt/revision from
        // whatever envelope IS on disk after a write attempt, regardless of
        // whether THAT write is what actually landed. If a different
        // publication from the SAME install wins the CAS race (same wire
        // ids and current model, only `parameterized` differs) and this
        // cycle's own enrichment write is rejected, cache.response still
        // held this cycle's own stale attempt while cache.revision now
        // matched the WINNING publication. inMemoryCacheMatchesEnvelope only
        // compares wire ids + currentModelId (both identical here), so it
        // read "already in sync" and kept serving the stale parameterized
        // flag under the winning publication's own metadata forever after.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            parameterized: true
        });

        // Warms cache.response + stamps cache.revision through the real
        // trusted path so the next call reaches the branch that races.
        await listCursorModels();

        let published = false;
        _setOnBeforeSharedCursorModelsCacheRenameForTests(() => {
            if (published) {
                return;
            }
            published = true;
            // Same wire ids + current model, different parameterized -- and
            // a fresh (non-preserveCapture) publish, the only write path
            // that bumps revision, so the in-flight enrichment write this
            // hook interrupts is rejected by the revision CAS check.
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]',
                parameterized: false
            });
        });

        await listCursorModels(); // This cycle's own write is rejected by the race above.

        _setOnBeforeSharedCursorModelsCacheRenameForTests(null);

        const result = await listCursorModels();

        expect(result.parameterized).not.toBe(true);
    });

    test('does not attach a family discovered under one Cursor profile to a catalog replaced by another profile', async () => {
        // First write uses the real resolved identity/profile so it passes
        // isEnvelopeTrusted naturally and listCursorModels takes the
        // enrichment-of-trusted-envelope path below.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        })
        const ownIdentity = getResolvedCursorExecutableIdentity()
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5 - Grok 5\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => {
                        // Same executable, DIFFERENT profile replaces the
                        // catalog mid-probe -- simulates another HAPI
                        // process with its own CURSOR_CONFIG_DIR sharing
                        // this cache file.
                        writeSharedCursorModelsCache({
                            success: true,
                            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                            currentModelId: 'composer-2.5[fast=false]'
                        }, {
                            capture: {
                                capturedAt: Date.now() + 60_000,
                                cursorExecutable: ownIdentity,
                                cursorProfile: '/some/other/profile/.cursor'
                            }
                        })
                        handler(0)
                    }, 20)
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        // The interloper's own disk envelope is untouched, not adopted --
        // a mismatched-identity replacement is not ours to merge into or
        // overwrite. It must still read back as the OTHER profile's own
        // write, exactly as that profile wrote it.
        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5')
        // The identity gate must also apply to what gets PERSISTED as
        // provenance, not just the immediate in-memory response -- otherwise
        // grok-5 would come back on the very next write or enrichment cycle
        // even though it was correctly excluded from this one's response.
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases ?? []).not.toContain('grok-5')
        // And THIS caller still gets back its own correct enrichment --
        // the interloper replacing the disk mid-probe must not make this
        // call return (or cache in-memory) the OTHER profile's catalog
        // instead of its own.
        expect(result.availableModels?.map((row) => row.modelId)).toEqual(['gpt-5.5[fast=false]'])
        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).toContain('grok-5')
    });

    test('keeps a family the replacement catalog already confirmed, even when this cycle\'s own probe does not rediscover it', async () => {
        // The replacement (`current`) is confirmed the SAME identity as
        // `sourceEnvelope` (unlike the profile-mismatch test above), so its
        // own already-persisted liveDiscoveredFamilyBases are valid evidence
        // too. Critically, grok-5 must be confirmed ONLY by the replacement
        // write mid-probe, NOT already present on the FIRST write -- if it
        // were already on sourceEnvelope's own liveDiscoveredFamilyBases,
        // enrichCursorModelsWithCliSkus would already seed liveDiscoveredBases
        // with it from its OWN pre-probe disk read, making this
        // indistinguishable from the merge-on-replace fix actually working.
        // A suffixed id (not a bare 'grok-5') is also required: a bare id
        // trivially satisfies attachCliSkusToResponse's `modelId === base`
        // shortcut regardless of liveDiscoveredBases.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        })
        const ownIdentity = getResolvedCursorExecutableIdentity()
        const ownProfile = getCursorCatalogProfileDir()
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => {
                        // SAME identity, a newer catalog replaces the disk
                        // mid-probe -- THIS write is what confirms grok-5-high,
                        // via its own extraFamilyBases, not inherited from
                        // the first write above (which had none).
                        writeSharedCursorModelsCache({
                            success: true,
                            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                            currentModelId: 'composer-2.5[fast=false]',
                            parameterized: true,
                            cliModelSkus: [{ modelId: 'grok-5-high', name: 'Grok 5 High' }]
                        }, {
                            capture: {
                                capturedAt: Date.now() + 60_000,
                                cursorExecutable: ownIdentity,
                                cursorProfile: ownProfile
                            },
                            extraFamilyBases: ['grok-5']
                        })
                        handler(0)
                    }, 20)
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).toContain('grok-5-high')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).toContain('grok-5-high')
    });

    test('does not let SKU enrichment restore currentModelId from the same capture', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
            ],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [
                { modelId: 'composer-2.5', name: 'Composer 2.5' }
            ]
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => {
                        writeSharedCursorModelsCache({
                            success: true,
                            availableModels: [
                                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                                { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                            ],
                            currentModelId: 'gpt-5.6[fast=false]'
                        })
                        handler(0)
                    }, 20)
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();

        expect(readSharedCursorModelsCache()?.currentModelId).toBe('gpt-5.6[fast=false]');
    });

    test('persists a family discovered by a warm picker request instead of returning it in memory only', async () => {
        // First call establishes a warm in-memory cache that matches a
        // trusted disk envelope exactly (same identity, same model ids) --
        // the condition the warm-read branch requires. The second call
        // reuses that warm state but the CLI probe now reports a brand-new
        // family; grok-5 is bare (no variant suffix) so the parameterized
        // gate does not apply.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        });
        spawnMock.mockImplementationOnce(() => ({
            stdout: { on: vi.fn() },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        await listCursorModels();

        spawnMock.mockImplementationOnce(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('grok-5 - Grok 5\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const warmResult = await listCursorModels();

        expect(warmResult.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
        // The in-memory response alone was always correct even before the
        // fix -- the bug was that this warm-read branch returned it without
        // ever persisting it, so a later read (or a resumed process) would
        // never see it. Only a disk check proves that's closed.
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId)).toContain('grok-5');
    });

    test('does not widen a fresh ACP probe response with a family live-discovered under a different profile', async () => {
        // Disk currently holds a DIFFERENT profile's envelope (another HAPI
        // process, a different CURSOR_CONFIG_DIR sharing this cache file)
        // with grok-5 confirmed under ITS OWN identity. The real environment
        // identity here is this describe block's installFakeCursorAgent
        // fixture, which does not match, so this read is untrusted
        // (isEnvelopeTrusted fails on the profile string) and listCursorModels
        // falls through to a fresh ACP probe -- the enrichment seed read
        // must not treat the foreign envelope's liveDiscoveredFamilyBases as
        // if it belonged to THIS probe's own executable+profile.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cliModelSkus: [{ modelId: 'grok-5', name: 'Grok 5' }]
        }, {
            capture: {
                capturedAt: Date.now(),
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: '/some/other/profile/.cursor'
            },
            extraFamilyBases: ['grok-5']
        })
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases).toEqual(['grok-5'])

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        })

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5')
    });

    test('does not import a cached SKU variant from a different Cursor profile even when the family base is legitimately shared', async () => {
        // Unlike grok-5 above (no wire at all), gpt-5.5 IS a legitimate wire
        // base for THIS profile too -- both profiles' Cursor installs happen
        // to offer the same family. The foreign profile's own confirmed
        // variant (gpt-5.5-high) is NOT necessarily something THIS profile's
        // Cursor install actually supports; sharing a family base is not the
        // same as sharing every variant under it. gpt-5.5-high must share
        // cursorCliSkuBaseId's base ('gpt-5.5') with the wire below, or the
        // ordinary wire-base filter -- not the identity gate under test --
        // would be what excludes it, same as grok-5 above. Before the fix,
        // `shared.cliModelSkus` was read with no identity check at all, so
        // this foreign variant would ride in under the shared base name.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            cliModelSkus: [{ modelId: 'gpt-5.5-high', name: 'GPT-5.5 High' }]
        }, {
            capture: {
                capturedAt: Date.now(),
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: '/some/other/profile/.cursor'
            }
        })

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]',
            parameterized: true
        })

        const result = await listCursorModels()

        expect(result.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.5-high')
    });

    test('prefers ACP wire probe over CLI slug probe when cache is empty', async () => {
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        });
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalled();
        expect(result.availableModels).toEqual([
            { modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }
        ]);
        expect(result.cliModelSkus?.some((row) => row.modelId === 'composer-2.5-fast')).toBe(true);
    });

    test('stamps the ACP-live capture with the same cwd-aware profile used for cache lookup, not an ambient re-derivation', async () => {
        // catalogCaptureFromAcpSnapshot used to re-derive the profile string
        // ambiently (no cwd), while listCursorModelsWhileAcpActive's own
        // cache lookup and disk-envelope checks use an explicit cwd. The two
        // only diverge when CURSOR_CONFIG_DIR is relative, but when they do,
        // this stamped the live write under a DIFFERENT profile than the one
        // the SAME cycle's cache entry and envelope checks use.
        const customCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-relative-cwd-'));
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        try {
            process.env.HAPI_INVOKED_CWD = customCwd;
            process.env.CURSOR_CONFIG_DIR = '.relative-cursor-profile';
            const cwdAwareProfile = getCursorCatalogProfileDir({ cwd: customCwd });
            const ambientProfile = getCursorCatalogProfileDir();
            // Sanity: confirm the scenario actually diverges, or this test
            // would pass regardless of which profile gets stamped.
            expect(cwdAwareProfile).not.toBe(ambientProfile);

            // catalogCaptureFromAcpSnapshot returns undefined outright
            // unless cursorExecutable is truthy, so a real resolvable
            // identity is needed here to reach the code path under test
            // (a null one would fall through to applyInMemoryCache's own
            // ambient fallback regardless of this fix).
            const ownIdentity = getResolvedCursorExecutableIdentity();
            expect(ownIdentity).not.toBeNull();
            vi.mocked(isAgentAcpTransportActive).mockReturnValue(true);
            setCursorAcpModelsSnapshot({
                availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=true]',
                capturedAt: Date.now(),
                cursorExecutable: ownIdentity
            });

            await listCursorModels();

            expect(readSharedCursorModelsCacheEnvelope()?.cursorProfile).toBe(cwdAwareProfile);
        } finally {
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            rmSync(customCwd, { recursive: true, force: true });
        }
    });

    test('passes the resolved Cursor profile into the CLI list-models probe', async () => {
        const custom = mkdtempSync(join(tmpdir(), 'hapi-cursor-list-profile-'));
        const previousNative = process.env.CURSOR_CONFIG_DIR;
        const previousAlias = process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
        try {
            delete process.env.CURSOR_CONFIG_DIR;
            process.env.HAPI_CURSOR_MCP_CONFIG_DIR = custom;
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: false,
                error: 'no wires'
            });
            spawnMock.mockImplementation(() => ({
                stdout: {
                    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                        if (event === 'data') {
                            handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                        }
                    })
                },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0);
                    }
                }),
                kill: vi.fn()
            }));

            await listCursorModels();

            expect(spawnMock).toHaveBeenCalled();
            const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined;
            expect(spawnEnv?.CURSOR_CONFIG_DIR).toBe(custom);
        } finally {
            if (previousNative === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousNative;
            if (previousAlias === undefined) delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
            else process.env.HAPI_CURSOR_MCP_CONFIG_DIR = previousAlias;
            rmSync(custom, { recursive: true, force: true });
        }
    });

    test('pins the CLI list-models probe to the profile this cycle resolved, even if ambient CURSOR_CONFIG_DIR changes mid-cycle', async () => {
        // runCursorModelProbe used to resolve CURSOR_CONFIG_DIR ambiently at
        // the moment it spawns, not pinned to the profile this specific
        // enrichment call believes it's enriching. Concurrent cold-discovery
        // cycles for different profiles can now genuinely overlap
        // (inflightByProfile), so something else mutating ambient state
        // during this cycle's own earlier await (the ACP probe) must not
        // leak into the CLI probe's own spawn env.
        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-pin-profile-a-'));
        const profileB = mkdtempSync(join(tmpdir(), 'hapi-cursor-pin-profile-b-'));
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        try {
            process.env.CURSOR_CONFIG_DIR = profileA;
            const resolvedProfileA = getCursorCatalogProfileDir();

            acpProbeMock.runCursorAcpModelProbe.mockImplementation(async () => {
                // Simulates a concurrent different-profile request mutating
                // ambient state while THIS cycle's own ACP probe is in flight.
                process.env.CURSOR_CONFIG_DIR = profileB;
                return { success: false, error: 'no wires' };
            });
            spawnMock.mockImplementation(() => ({
                stdout: {
                    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                        if (event === 'data') {
                            handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                        }
                    })
                },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0);
                    }
                }),
                kill: vi.fn()
            }));

            await listCursorModels();

            expect(spawnMock).toHaveBeenCalled();
            const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined;
            expect(spawnEnv?.CURSOR_CONFIG_DIR).toBe(resolvedProfileA);
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            rmSync(profileA, { recursive: true, force: true });
            rmSync(profileB, { recursive: true, force: true });
        }
    });

    test('passes this cycle\'s invokedCwd-aware directory into the ACP probe, not ambient process.cwd()', async () => {
        // Before this fix, runCursorAcpModelProbe() was called with no
        // argument at all, so it resolved its OWN profile from ambient
        // getInvokedCwd() while `capture` (and the CLI enrichment that
        // follows) is pinned to invokedCwd -- an RPC handler supplying a
        // working directory different from this process's own invoked cwd
        // would have its ACP wire catalog published under the WRONG
        // profile.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const previousCwd = process.cwd();
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-probe-ambient-'));
        const invokedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-probe-invoked-'));
        try {
            mkdirSync(join(runnerCwd, 'cursor-home'), { recursive: true });
            mkdirSync(join(invokedCwd, 'cursor-home'), { recursive: true });
            process.chdir(runnerCwd);
            process.env.HAPI_INVOKED_CWD = invokedCwd;
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';

            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' });
            spawnMock.mockImplementation(() => ({
                stdout: { on: vi.fn() },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(1), 0);
                    }
                }),
                kill: vi.fn()
            }));

            await listCursorModels();

            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledWith(invokedCwd, expect.any(Function));
        } finally {
            process.chdir(previousCwd);
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            rmSync(runnerCwd, { recursive: true, force: true });
            rmSync(invokedCwd, { recursive: true, force: true });
        }
    });

    test('stamps a successful ACP probe response with the identity the probe itself reports, not the identity pinned before it ran', async () => {
        // Dimension: this is a pure wiring test, not a re-test of WHEN
        // runCursorAcpModelProbe's onCapture fires (covered directly in
        // cursorAcpModelProbe.test.ts). It asserts listCursorModels
        // actually USES the probe-reported capture to stamp its response
        // instead of its own earlier-pinned `capture` -- the fabricated
        // identity below deliberately differs from ambient reality, so a
        // regression that silently kept using the stale pre-probe capture
        // would still persist `origin`, not this value, and the test would
        // catch it.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()
        const fabricatedPostSpawnIdentity = {
            path: '/fake/post-spawn/agent',
            realPath: '/fake/post-spawn/agent-real',
            mtimeMs: 123456,
            size: 999,
            ino: 42
        }

        acpProbeMock.runCursorAcpModelProbe.mockImplementation(async (_cwd, onCapture) => {
            onCapture?.({
                capturedAt: Date.now(),
                cursorExecutable: fabricatedPostSpawnIdentity,
                cursorProfile: getCursorCatalogProfileDir(),
                cursorSelector: currentCursorSelector(),
                resolvedPath: currentResolvedCursorPath()
            })
            return {
                success: true,
                availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
                currentModelId: 'gpt-5.5[fast=false]'
            }
        })

        await listCursorModels()

        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(fabricatedPostSpawnIdentity)
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).not.toEqual(origin)
    })

    test('spawns the CLI list-models probe under this cycle\'s invokedCwd-aware profile, not the ambient one snapshotLiveCatalogCapture resolves', async () => {
        // snapshotLiveCatalogCapture (used to hold the producing capture
        // across the ACP probe's await) resolves its own cursorProfile
        // ambiently -- no cwd -- while requestedProfile up top is
        // invokedCwd-aware. The two only diverge when CURSOR_CONFIG_DIR is
        // relative and this process's invoked cwd differs from its own
        // process.cwd() (a spawned runner child): exactly the case profile
        // pinning exists for. The CLI probe must still spawn under
        // requestedProfile, not whatever capture.cursorProfile carries.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const previousCwd = process.cwd();
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-probe-ambient-'));
        const invokedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-probe-invoked-'));
        try {
            mkdirSync(join(runnerCwd, 'cursor-home'), { recursive: true });
            mkdirSync(join(invokedCwd, 'cursor-home'), { recursive: true });
            process.chdir(runnerCwd);
            process.env.HAPI_INVOKED_CWD = invokedCwd;
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';
            const resolvedInvokedProfile = getCursorCatalogProfileDir({ cwd: invokedCwd });

            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' });
            spawnMock.mockImplementation(() => ({
                stdout: {
                    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                        if (event === 'data') {
                            handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                        }
                    })
                },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0);
                    }
                }),
                kill: vi.fn()
            }));

            await listCursorModels();

            expect(spawnMock).toHaveBeenCalled();
            const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined;
            expect(spawnEnv?.CURSOR_CONFIG_DIR).toBe(resolvedInvokedProfile);
        } finally {
            process.chdir(previousCwd);
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            rmSync(runnerCwd, { recursive: true, force: true });
            rmSync(invokedCwd, { recursive: true, force: true });
        }
    });

    test('spawns the SKU-enrichment probe under this cycle\'s invokedCwd-aware profile when the ACP probe returns a wire catalog', async () => {
        // Distinct code path from the sibling test above: when the ACP probe
        // DOES return a wire catalog (the common case), listCursorModels
        // takes a different branch straight to applyInMemoryCache, which
        // builds its own expectedIdentity from the SAME capture and reaches
        // the CLI probe via enrichCursorModelsWithCliSkus's internal
        // runCursorModelProbe call -- a second, separate spawn site that
        // pinning this cycle's own profile override (the sibling test's fix)
        // does not touch at all, since it lives entirely inside
        // snapshotLiveCatalogCapture/liveCatalogCapture's own resolution.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const previousCwd = process.cwd();
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-enrich-ambient-'));
        const invokedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-enrich-invoked-'));
        try {
            mkdirSync(join(runnerCwd, 'cursor-home'), { recursive: true });
            mkdirSync(join(invokedCwd, 'cursor-home'), { recursive: true });
            process.chdir(runnerCwd);
            process.env.HAPI_INVOKED_CWD = invokedCwd;
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';
            const resolvedInvokedProfile = getCursorCatalogProfileDir({ cwd: invokedCwd });

            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            });
            spawnMock.mockImplementation(() => ({
                stdout: {
                    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                        if (event === 'data') {
                            handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                        }
                    })
                },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0);
                    }
                }),
                kill: vi.fn()
            }));

            await listCursorModels();

            expect(spawnMock).toHaveBeenCalled();
            const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined;
            expect(spawnEnv?.CURSOR_CONFIG_DIR).toBe(resolvedInvokedProfile);
        } finally {
            process.chdir(previousCwd);
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            rmSync(runnerCwd, { recursive: true, force: true });
            rmSync(invokedCwd, { recursive: true, force: true });
        }
    });

    test('rejects the CLI list-models probe when the resolved Cursor executable changes between capture and spawn', async () => {
        // expectedIdentity is captured once per cycle, before the ACP
        // probe's own await -- ambient PATH/HAPI_CURSOR_PATH is process-wide
        // state a concurrent request (or an operator swapping installs) can
        // genuinely change in that gap. The probe must reject rather than
        // attribute a DIFFERENT executable's --list-models output to this
        // cycle's identity.
        const secondAgent = installFakeCursorAgent();
        try {
            acpProbeMock.runCursorAcpModelProbe.mockImplementation(async () => {
                // Simulates the executable changing while this cycle's own
                // ACP probe is in flight (e.g. a concurrent different-profile
                // cycle resolving a different install on shared ambient PATH).
                secondAgent.restore();
                return { success: false, error: 'no wires' };
            });

            const result = await listCursorModels();

            expect(spawnMock).not.toHaveBeenCalled();
            expect(result).toEqual({
                success: false,
                error: expect.stringContaining('Cursor executable identity changed before the CLI probe could run')
            });
        } finally {
            // Idempotent: the mock already restored PATH on the success path;
            // this only matters if the test fails before the mock runs.
            secondAgent.restore();
        }
    });

    test('preserves a capture\'s own null executable fingerprint instead of adopting a fresh ambient resolve', async () => {
        // capture.cursorExecutable was null (opaque launcher at capture
        // time) -- a `??` fallback here would silently replace that null
        // with whatever resolves NOW, across the intervening ACP probe
        // await. If a fingerprintable launcher takes the opaque one's place
        // in that gap (PATH change, in-place swap), the TOCTOU check in
        // runCursorModelProbe then compares that SAME fresh resolve against
        // itself -- self-agreeing, unable to ever reject -- instead of
        // comparing it against the null the capture actually recorded,
        // which would correctly mismatch and reject.
        fakeAgent?.restore()
        expect(getResolvedCursorExecutableIdentity()).toBeNull()

        const installedMidProbe: { agent: { path: string; restore: () => void } | null } = { agent: null }
        acpProbeMock.runCursorAcpModelProbe.mockImplementation(async () => {
            installedMidProbe.agent = installFakeCursorAgent()
            return {
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            }
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5 - Composer 2.5\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        try {
            await listCursorModels()

            expect(spawnMock).not.toHaveBeenCalled()
        } finally {
            installedMidProbe.agent?.restore()
        }
    })

    test('does not cache CLI slug probe when ACP probe returns no wires', async () => {
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: false,
            error: 'no acp'
        });
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5 - Composer 2.5 (current)\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }));

        const result = await listCursorModels();

        expect(result).toEqual({
            success: true,
            availableModels: [],
            currentModelId: null
        });
    });

    test('skips CLI slug probe when spawn lease is held after guard reads inactive', async () => {
        const { acquireAgentCliSpawnLeaseSync, _resetAgentCliSpawnLeaseForTests } = await import(
            '@hapi/protocol/agentCliSpawnLease'
        )
        acquireAgentCliSpawnLeaseSync(testHapiHome)
        vi.mocked(isAgentAcpTransportActive).mockReturnValueOnce(false)
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: false,
            error: 'no wires'
        })

        const result = await listCursorModels()

        expect(spawnMock).not.toHaveBeenCalled()
        expect(result.success).toBe(false)
        expect(result.error).toContain('ACP transport is active')
        _resetAgentCliSpawnLeaseForTests(testHapiHome)
    })

    test('does not spawn list-models when ACP marker appears after lease acquire', async () => {
        vi.mocked(isAgentAcpTransportActive)
            .mockReturnValueOnce(false)
            .mockReturnValueOnce(false)
            .mockReturnValueOnce(true)
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: false,
            error: 'no wires'
        })

        const result = await listCursorModels()

        expect(spawnMock).not.toHaveBeenCalled()
        expect(result.success).toBe(false)
        expect(result.error).toContain('ACP transport is active')
    })

    test('does not adopt a different profile\'s surviving snapshot as this seed\'s own enrichment source', async () => {
        // seedCursorModelsCache's own enrichment read used to trust whatever
        // envelope happened to be on disk with no identity check at all --
        // a different profile's real, non-empty catalog would get treated
        // as "this seed's surviving snapshot" (the "an older session's live
        // write is skipped" case below) purely because it was sitting on
        // disk when this seed call happened to run, triggering a probe and
        // a rewrite attributed to the FOREIGN profile's own identity.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        })

        seedCursorModelsCache(
            { success: true, availableModels: [], currentModelId: null },
            { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/this/seed/own/.cursor' }
        )
        await new Promise((resolve) => setTimeout(resolve, 30))

        expect(spawnMock).not.toHaveBeenCalled()
    })

    test('spawns the seed\'s own SKU-enrichment probe under its own capture profile when its own write does not survive', async () => {
        // seedCursorModelsCache's own write is best-effort: an unusable
        // response (here, a malformed cliModelSkus entry) makes
        // writeSharedCursorModelsCache skip the write silently, leaving
        // nothing on disk for this seed to read back -- sourceEnvelope ends
        // up null even though capture (this call's own correctly-resolved
        // identity) is still available. applyInMemoryCache's enrichment
        // branch used to fall straight to expectedIdentity = null whenever
        // sourceEnvelope was null, dropping capture and falling through to
        // ambient profile resolution for its OWN SKU-enrichment probe -- the
        // same symptom as the live-path bug this round's other fix closes.
        const fake = installFakeCursorAgent()
        try {
            spawnMock.mockImplementation(() => ({
                stdout: {
                    on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                        if (event === 'data') {
                            handler(Buffer.from('composer-2.5 - Composer 2.5\n'));
                        }
                    })
                },
                stderr: { on: vi.fn() },
                on: vi.fn((event: string, handler: (code: number) => void) => {
                    if (event === 'exit') {
                        setTimeout(() => handler(0), 0);
                    }
                }),
                kill: vi.fn()
            }))

            const seedCapture = {
                capturedAt: Date.now(),
                cursorExecutable: getResolvedCursorExecutableIdentity(),
                cursorProfile: '/distinct/seed/own/.cursor',
                cursorSelector: null
            }
            expect(readSharedCursorModelsCache()).toBeNull()

            seedCursorModelsCache(
                {
                    success: true,
                    availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                    currentModelId: 'composer-2.5[fast=false]',
                    // Empty modelId fails hasUsableModelId -> isUsableModelsResponse
                    // is false for the WHOLE response -> writeSharedCursorModelsCache
                    // skips the write, but wires.length is still > 0 from
                    // availableModels above, so enrichment still probes.
                    cliModelSkus: [{ modelId: '', name: 'unusable' }]
                },
                seedCapture
            )

            // Confirms the write genuinely did not survive -- sourceEnvelope
            // is null for the reason this test claims, not some other path.
            // Checked synchronously, before enrichment's own (later, valid)
            // write can land and mask the seed's own failed write.
            expect(readSharedCursorModelsCache()).toBeNull()

            await new Promise((resolve) => setTimeout(resolve, 30))

            expect(spawnMock).toHaveBeenCalled()
            const spawnEnv = spawnMock.mock.calls[0]?.[2]?.env as NodeJS.ProcessEnv | undefined
            expect(spawnEnv?.CURSOR_CONFIG_DIR).toBe('/distinct/seed/own/.cursor')
        } finally {
            fake.restore()
        }
    })

    test('prefers live ACP snapshot over cache while ACP transport is active', async () => {
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        seedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'stale' }],
            currentModelId: 'stale'
        })
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5-fast', name: 'Composer 2.5 Fast' }],
            currentModelId: 'composer-2.5-fast'
        })

        const result = await listCursorModels()

        expect(result.currentModelId).toBe('composer-2.5-fast')
    })

    test('does not let an older seed republish overwrite a newer catalog', async () => {
        const fake = installFakeCursorAgent()
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }))
        try {
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                    { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                ],
                currentModelId: 'gpt-5.6[fast=false]'
            })
            _setCursorCatalogCaptureCapturedAtForTests(Date.now() - 60_000)
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            })
            await vi.waitFor(() => {
                expect(spawnMock).toHaveBeenCalled()
            })
            await new Promise((resolve) => setTimeout(resolve, 30))

            expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
                'composer-2.5[fast=false]',
                'gpt-5.6[fast=false]'
            ])
        } finally {
            fake.restore()
        }
    })

    test('does not let an older seed restore the previous current model', async () => {
        const fake = installFakeCursorAgent()
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'));
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0);
                }
            }),
            kill: vi.fn()
        }))
        try {
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                    { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                ],
                currentModelId: 'gpt-5.6[fast=false]'
            })
            _setCursorCatalogCaptureCapturedAtForTests(Date.now() - 60_000)
            seedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                    { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
                ],
                currentModelId: 'composer-2.5[fast=false]'
            })
            await vi.waitFor(() => {
                expect(spawnMock).toHaveBeenCalled()
            })
            await new Promise((resolve) => setTimeout(resolve, 30))

            expect(readSharedCursorModelsCache()?.currentModelId).toBe('gpt-5.6[fast=false]')
        } finally {
            fake.restore()
        }
    })

    test('does not stamp a replacement capture onto a leftover ACP snapshot', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })
        const original = readSharedCursorModelsCacheEnvelope()?.cursorExecutable
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cursorExecutable: original,
            capturedAt: Date.now()
        })
        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        captureCursorCatalogOriginIdentity()
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: false,
            error: 'replacement still initializing'
        })
        spawnMock.mockImplementation(() => ({
            stdout: { on: vi.fn() },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(1), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(original)
        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
    })

    test('does not restamp a leftover snapshot while ACP is still marked active', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })
        const original = readSharedCursorModelsCacheEnvelope()?.cursorExecutable
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cursorExecutable: original,
            capturedAt: Date.now()
        })
        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        captureCursorCatalogOriginIdentity()
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)

        await listCursorModels()

        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(original)
        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
    })

    test('serves the live ACP snapshot from the actively-connected backend even though the on-disk executable has since been upgraded', async () => {
        // Dimension the "leftover snapshot" tests above do not vary: there,
        // the ACP snapshot and the shared disk envelope carry the EXACT same
        // payload, so passing cannot distinguish "served via the live
        // acp-snapshot branch" from "served via some other fallback that
        // happens to agree." Here the snapshot carries a model the disk
        // envelope / warm cache never saw, so only the live-serve branch can
        // produce it. The connection itself is never torn down (no
        // setCursorAcpModelsSnapshot(null)) -- only the on-disk file
        // changes, simulating an in-place upgrade of an install while the
        // already-running, already-connected backend process is unaffected.
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]',
            cursorExecutable: origin,
            capturedAt: Date.now()
        })

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        expect(getResolvedCursorExecutableIdentity()).not.toEqual(origin)

        const result = await listCursorModels()

        expect(result.currentModelId).toBe('composer-2.5[fast=false]')
    })

    test('does not enrich from a different profile\'s envelope while ACP transport is active', async () => {
        // With no ACP snapshot set, listCursorModelsWhileAcpActive falls
        // through to "session child writes the on-disk cache; prefer it
        // over this process's in-memory entry" -- that fallback used to
        // trust whatever envelope was on disk with no profile check at all.
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6[fast=true]'
        }, {
            capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
        })

        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-active-profile-a-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            process.env.CURSOR_CONFIG_DIR = profileA

            const result = await listCursorModels()

            expect(result.currentModelId).not.toBe('gpt-5.6[fast=true]')
            expect(result.availableModels?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.6[fast=true]')
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
        }
    })

    test('does not enrich from a same-profile envelope confirmed under a different HAPI_CURSOR_PATH selector while ACP transport is active', async () => {
        // Same profile is also not sufficient here: an operator can
        // explicitly point HAPI_CURSOR_PATH at a different install while
        // sharing one profile.
        vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-active-selector-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            process.env.CURSOR_CONFIG_DIR = profileA
            const ownProfile = getCursorCatalogProfileDir()
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6[fast=true]'
            }, {
                capture: {
                    capturedAt: Date.now(),
                    cursorExecutable: null,
                    cursorProfile: ownProfile,
                    cursorSelector: '/opt/cursor-canary/agent'
                }
            })

            const result = await listCursorModels()

            expect(result.currentModelId).not.toBe('gpt-5.6[fast=true]')
            expect(result.availableModels?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.6[fast=true]')
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
        }
    })

    test('serves a newer trusted disk catalog instead of stale in-memory rows', async () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'retired-family[fast=false]', name: 'retired-family' }],
            currentModelId: 'retired-family[fast=false]'
        })
        await listCursorModels()

        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const result = await listCursorModels()

        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
    })

    test('serves a self-written envelope warm on the next request, via invokedCwd not ambient process.cwd()', async () => {
        // Goes through the REAL write path (a genuine cold-discovery cycle),
        // not a hand-stamped envelope -- snapshotLiveCatalogCapture used to
        // resolve its own cursorProfile ambiently even when this cycle
        // already had an invokedCwd-aware one, so a self-written envelope
        // could never satisfy isEnvelopeTrusted's own invokedCwd-aware check
        // whenever this process's invoked cwd differs from its own
        // process.cwd() (a spawned runner child): the write stamped one
        // profile, the trust check compared against another, permanently
        // forcing cold re-discovery on every single request instead of ever
        // serving the already-confirmed warm catalog.
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD
        const previousCwd = process.cwd()
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-trust-ambient-'))
        const invokedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-trust-invoked-'))
        try {
            mkdirSync(join(runnerCwd, 'cursor-home'), { recursive: true })
            mkdirSync(join(invokedCwd, 'cursor-home'), { recursive: true })
            process.chdir(runnerCwd)
            process.env.HAPI_INVOKED_CWD = invokedCwd
            process.env.CURSOR_CONFIG_DIR = 'cursor-home'

            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            })

            const first = await listCursorModels()
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
            expect(first.availableModels?.map((row) => row.modelId)).toEqual([
                'composer-2.5[fast=false]'
            ])

            // Simulates a fresh process picking up the same on-disk cache
            // file: only the disk envelope + isEnvelopeTrusted can serve
            // this request now, not a same-process warm in-memory hit.
            _clearInMemoryCursorModelsCacheForTests()

            const second = await listCursorModels()

            // A trusted envelope is served directly; an untrusted one forces
            // cold discovery, which always starts with another ACP probe.
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
            expect(second.availableModels?.map((row) => row.modelId)).toEqual([
                'composer-2.5[fast=false]'
            ])
            expect(second.currentModelId).toBe('composer-2.5[fast=false]')
        } finally {
            process.chdir(previousCwd)
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd
            rmSync(runnerCwd, { recursive: true, force: true })
            rmSync(invokedCwd, { recursive: true, force: true })
        }
    })

    test('reprobes when the shared catalog is readable but untrusted', async () => {
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true })
        writeFileSync(join(testHapiHome, 'cache', 'cursor-models.json'), JSON.stringify({
            version: 2,
            capturedAt: Date.now(),
            response: {
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            }
        }))
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6[fast=false]'
        })

        const result = await listCursorModels()

        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalled()
        expect(result.availableModels?.map((row) => row.modelId)).toEqual(['gpt-5.6[fast=false]'])
    })

    test('keeps an untrusted wire catalog when discovery only returns CLI slugs', async () => {
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true })
        writeFileSync(join(testHapiHome, 'cache', 'cursor-models.json'), JSON.stringify({
            version: 2,
            capturedAt: Date.now(),
            // This profile's OWN prior disk cache -- must match for the
            // untrusted-fallback reads (no probe evidence of their own) to
            // still serve it, now that those are profile-gated.
            cursorProfile: getCursorCatalogProfileDir(),
            response: {
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=false]'
            }
        }))
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: false,
            error: 'no acp'
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5 - Composer 2.5 (current)\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(result.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toBeNull()
    })

    test('prefers a newer matching disk envelope over a stale warm response when the launcher is unverifiable', async () => {
        // The warm fast path used to return cache.response as soon as its
        // OWN identity matched ambient state, without checking whether a
        // newer disk envelope (same identity, published by a session that
        // ran and exited) had since arrived -- the very next branch already
        // knows how to adopt that newer envelope, but never got a chance to
        // run.
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-unverifiable-newer-envelope-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.currentModelId).toBe('composer-2.5[fast=false]')

        // A session using the SAME (still-unverifiable) install published a
        // newer catalog and exited -- same identity, no swap, just newer
        // evidence than what this process's own warm cache holds.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [
                { modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' },
                { modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }
            ],
            currentModelId: 'gpt-5.6[fast=false]'
        })

        const second = await listCursorModels()

        expect(second.currentModelId).toBe('gpt-5.6[fast=false]')
        expect(second.availableModels?.map((row) => row.modelId)).toContain('gpt-5.6[fast=false]')
    })

    test('reuses a fresh catalog for the picker when the launcher payload is unverifiable', async () => {
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-unverifiable-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=false]'])
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)

        const second = await listCursorModels()
        expect(second.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=false]'])
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
    })

    test('does not reach the no-fingerprint fast path for an envelope stamped while the launcher was still fingerprintable', async () => {
        // Dimension the test above does not vary: there, the launcher is
        // unverifiable from the very start, so the envelope's own
        // cursorExecutable is null too -- the no-fingerprint fast path and a
        // (hypothetical) fingerprint-aware one would agree by coincidence.
        // Here the launcher STARTS fingerprintable (the envelope gets
        // stamped with a REAL fingerprint) and only becomes opaque
        // afterward, replaced in place at the SAME resolved path with no
        // selector change -- profile/selector/resolvedPath all still match,
        // so sharedEnvelopeMatchesProfile alone cannot tell this transition
        // apart from "always been unverifiable." Only checking the
        // envelope's own recorded cursorExecutable can.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=false]'])
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).not.toBeNull()
        expect(getResolvedCursorExecutableIdentity()).not.toBeNull()

        // Replace the SAME path with an opaque wrapper: a bare symlink (POSIX)
        // or a trivial .cmd with no cursor-agent.ps1 dispatch (Windows) --
        // neither resolveCursorIdentityTarget pattern this fixture used to
        // match as a fingerprintable payload.
        const agentDir = dirname(fakeAgent!.path)
        rmSync(fakeAgent!.path, { force: true })
        if (process.platform === 'win32') {
            writeFileSync(fakeAgent!.path, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(agentDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            symlinkSync(shim, fakeAgent!.path)
        }
        expect(getResolvedCursorExecutableIdentity()).toBeNull()

        _clearInMemoryCursorModelsCacheForTests()
        acpProbeMock.runCursorAcpModelProbe.mockClear()
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[fast=false]'
        })

        const second = await listCursorModels()

        // Rediscovery was attempted -- not silently skipped by serving the
        // stale fingerprinted envelope through the no-fingerprint fast path.
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
        expect(second.availableModels?.map((row) => row.modelId)).toEqual(['gpt-5.5[fast=false]'])
    })

    test('does not reuse the in-memory catalog once the selector changes while the executable stays unverifiable', async () => {
        // Mirrors the disk-envelope check right above it -- the IN-MEMORY
        // fast path used to trust cache.response with no check at all once
        // the executable was unverifiable, so a change of HAPI_CURSOR_PATH
        // mid-TTL (two different opaque installs sharing a profile) would
        // keep serving the FIRST install's cached catalog.
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-unverifiable-selector-switch-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }
        expect(getResolvedCursorExecutableIdentity()).toBeNull()

        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })

        const first = await listCursorModels()
        expect(first.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=false]'])
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)

        const previousCursorPath = process.env.HAPI_CURSOR_PATH
        try {
            // A second, also-unverifiable, also-opaque wrapper at a
            // DIFFERENT location -- the executable fingerprint cannot
            // discriminate (both null), so the selector is the one ambient
            // signal left that the install changed.
            process.env.HAPI_CURSOR_PATH = join(binDir, 'a-different-wrapper')
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6[fast=true]'
            })

            const second = await listCursorModels()

            // Still well within the 60s in-memory TTL, so the only thing
            // that changed between calls is the selector.
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(2)
            expect(second.currentModelId).toBe('gpt-5.6[fast=true]')
        } finally {
            if (previousCursorPath === undefined) delete process.env.HAPI_CURSOR_PATH
            else process.env.HAPI_CURSOR_PATH = previousCursorPath
        }
    })

    test('does not reuse a different profile\'s fresh disk envelope when the executable identity is unverifiable', async () => {
        // getResolvedCursorExecutableIdentity() is ambient (ignores cwd), so
        // it resolves to the SAME null value for every concurrent profile's
        // request when the launcher cannot be fingerprinted -- the disk-
        // envelope reuse branch this exercises had no profile check of its
        // own, unlike the in-memory cache branch right above it (already
        // profile-keyed via cacheByProfile). Without one, this profile's
        // request would trust a DIFFERENT profile's fresh envelope just
        // because the executable identity check could not discriminate.
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-unverifiable-cross-profile-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }
        expect(getResolvedCursorExecutableIdentity()).toBeNull()

        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-a-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            // A different profile's fresh envelope, written directly (no
            // probe needed) -- simulates another HAPI process / CURSOR_CONFIG_DIR
            // sharing this cache file.
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6[fast=true]'
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: '/some/other/profile/.cursor' }
            })

            process.env.CURSOR_CONFIG_DIR = profileA
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [],
                currentModelId: null
            })

            const result = await listCursorModels()

            expect(result.currentModelId).not.toBe('gpt-5.6[fast=true]')
            expect(result.availableModels?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.6[fast=true]')
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
        }
    })

    test('does not reuse a disk envelope confirmed under a different HAPI_CURSOR_PATH selector when the executable identity is unverifiable', async () => {
        // Same profile is also not sufficient for the unverifiable-identity
        // fast path: an operator can explicitly point HAPI_CURSOR_PATH at a
        // different (also unfingerprintable) install while sharing one
        // profile -- the selector has to match too, or this profile's
        // request would trust a disk envelope confirmed under the OTHER
        // selected executable.
        fakeAgent?.restore()
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-unverifiable-selector-'))
        const windows = process.platform === 'win32'
        let agentPath: string
        if (windows) {
            const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
                .split(';')
                .map((entry) => entry.trim())
                .find((entry) => entry.toLowerCase() === '.cmd')
            agentPath = join(binDir, `agent${match ?? '.cmd'}`)
            writeFileSync(agentPath, '@echo off\r\nexit /b 0\r\n')
        } else {
            const shim = join(binDir, 'agent.cmd')
            writeFileSync(shim, '@echo off\r\nexit /b 0\r\n')
            chmodSync(shim, 0o755)
            agentPath = join(binDir, 'agent')
            symlinkSync(shim, agentPath)
        }
        const previousPath = process.env.PATH
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
        fakeAgent = {
            path: agentPath,
            restore: () => {
                if (previousPath === undefined) delete process.env.PATH
                else process.env.PATH = previousPath
                rmSync(binDir, { recursive: true, force: true })
            }
        }
        expect(getResolvedCursorExecutableIdentity()).toBeNull()

        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-selector-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            process.env.CURSOR_CONFIG_DIR = profileA
            const ownProfile = getCursorCatalogProfileDir()
            // Confirmed under a DIFFERENT selected override, same profile,
            // both unverifiable.
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6[fast=true]'
            }, {
                capture: {
                    capturedAt: Date.now(),
                    cursorExecutable: null,
                    cursorProfile: ownProfile,
                    cursorSelector: '/opt/cursor-canary/agent'
                }
            })

            // No HAPI_CURSOR_PATH configured for THIS read -- currentCursorSelector() is null.
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [],
                currentModelId: null
            })

            const result = await listCursorModels()

            expect(result.currentModelId).not.toBe('gpt-5.6[fast=true]')
            expect(result.availableModels?.map((row) => row.modelId) ?? []).not.toContain('gpt-5.6[fast=true]')
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
        }
    })

    test('does not serve a disk envelope confirmed under a different HAPI_CURSOR_PATH selector as the CLI-probe success fallback', async () => {
        // The test above exercises the catch-block selector check (the
        // executable is unverifiable there, so runCursorModelProbe rejects
        // before it can even spawn). This one needs a RESOLVABLE executable
        // so the CLI probe actually succeeds and reaches the separate
        // "success fallback" selector check a few lines earlier in the same
        // function -- a distinct site with its own gap.
        const ownProfile = getCursorCatalogProfileDir()
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'sentinel-canary-model', name: 'Sentinel Canary' }],
            currentModelId: 'sentinel-canary-model'
        }, {
            capture: {
                capturedAt: Date.now(),
                cursorExecutable: null,
                cursorProfile: ownProfile,
                cursorSelector: '/opt/cursor-canary/agent'
            }
        })

        // No HAPI_CURSOR_PATH configured for THIS read -- currentCursorSelector() is null.
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({ success: false, error: 'no wires' })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5 - Composer 2.5\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    setTimeout(() => handler(0), 0)
                }
            }),
            kill: vi.fn()
        }))

        const result = await listCursorModels()

        expect(result).toEqual({ success: true, availableModels: [], currentModelId: null })
        expect(result.availableModels?.map((row) => row.modelId) ?? []).not.toContain('sentinel-canary-model')
    })

    test('keeps probe rows bound to the executable captured before overlapping discovery', async () => {
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        let releaseProbe: ((value: {
            success: true;
            availableModels: Array<{ modelId: string; name: string }>;
            currentModelId: string;
        }) => void) | undefined
        acpProbeMock.runCursorAcpModelProbe.mockImplementation(() => new Promise((resolve) => {
            releaseProbe = resolve
        }))

        let releaseListModels: (() => void) | undefined
        const listModelsHeld = new Promise<void>((resolve) => {
            releaseListModels = resolve
        })
        spawnMock.mockImplementation(() => ({
            stdout: {
                on: vi.fn((event: string, handler: (chunk: Buffer) => void) => {
                    if (event === 'data') {
                        handler(Buffer.from('composer-2.5-fast - Composer 2.5 Fast\n'))
                    }
                })
            },
            stderr: { on: vi.fn() },
            on: vi.fn((event: string, handler: (code: number) => void) => {
                if (event === 'exit') {
                    void listModelsHeld.then(() => handler(0))
                }
            }),
            kill: vi.fn()
        }))

        const first = listCursorModels()
        await vi.waitFor(() => {
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
        })
        releaseProbe?.({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })
        await vi.waitFor(() => {
            expect(spawnMock).toHaveBeenCalled()
        })

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        const second = listCursorModels()
        // Publication is still in flight. A second picker request must join it
        // instead of recapturing the upgraded executable for the first rows.
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
        releaseListModels?.()
        await Promise.all([first, second])

        const envelope = readSharedCursorModelsCacheEnvelope()
        expect(envelope?.response.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(envelope?.cursorExecutable).toEqual(origin)
        expect(envelope?.cursorExecutable).not.toEqual(upgraded)
    })

    test('keeps picker probe rows bound to the executable that produced them after a handoff recapture', async () => {
        const origin = getResolvedCursorExecutableIdentity()
        expect(origin).not.toBeNull()

        let releaseProbe: ((value: {
            success: true;
            availableModels: Array<{ modelId: string; name: string }>;
            currentModelId: string;
        }) => void) | undefined
        acpProbeMock.runCursorAcpModelProbe.mockImplementation(() => new Promise((resolve) => {
            releaseProbe = resolve
        }))

        const listing = listCursorModels()
        await vi.waitFor(() => {
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)
        })

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-upgraded' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        // Local-to-remote handoff recaptures the process-wide origin while the
        // picker probe is still in flight.
        captureCursorCatalogOriginIdentity()
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        releaseProbe?.({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })
        await listing

        const envelope = readSharedCursorModelsCacheEnvelope()
        expect(envelope?.response.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(envelope?.cursorExecutable).toEqual(origin)
        expect(envelope?.cursorExecutable).not.toEqual(upgraded)
    })

    test('does not restamp seeded ACP rows after a later recapture', () => {
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        })
        const origin = readSharedCursorModelsCacheEnvelope()?.cursorExecutable
        expect(origin).toBeTruthy()
        captureCursorCatalogOriginIdentity()
        const capture = snapshotLiveCatalogCapture()

        writeFileSync(
            cursorAgentIdentityPath(fakeAgent!.path),
            process.platform === 'win32' ? 'v2-seed' : '#!/bin/sh\nexit 0\n# upgraded\n'
        )
        if (process.platform !== 'win32') {
            chmodSync(fakeAgent!.path, 0o755)
        }
        captureCursorCatalogOriginIdentity()
        const upgraded = getResolvedCursorExecutableIdentity()
        expect(upgraded).not.toEqual(origin)

        seedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=false]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=false]'
        }, capture)

        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).toEqual(origin)
        expect(readSharedCursorModelsCacheEnvelope()?.cursorExecutable).not.toEqual(upgraded)
    })

    test('still dedupes concurrent requests for the SAME Cursor profile to one probe', async () => {
        // Positive control for the next test: without this, a change that
        // disabled in-flight dedup entirely would still pass "different
        // profiles don't share a result" trivially.
        let release: ((value: { success: true; availableModels: Array<{ modelId: string; name: string }>; currentModelId: string }) => void) | undefined
        acpProbeMock.runCursorAcpModelProbe.mockImplementation(() => new Promise((resolve) => {
            release = resolve
        }))

        const first = listCursorModels()
        const second = listCursorModels()

        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)

        release?.({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })
        const [firstResult, secondResult] = await Promise.all([first, second])
        expect(firstResult.currentModelId).toBe('composer-2.5[fast=true]')
        expect(secondResult.currentModelId).toBe('composer-2.5[fast=true]')
    })

    test('joins an in-flight discovery for the SAME profile even once the probe makes the ACP guard report active', async () => {
        // Dimension the test above does not vary: there,
        // isAgentAcpTransportActive() stays false throughout. Here the
        // in-flight PROBE ITSELF flips it true (it spawns Cursor under the
        // same cross-process spawn lease a live ACP session uses) -- before
        // this fix, a second concurrent call for the SAME profile would see
        // the guard now active and get routed to
        // listCursorModelsWhileAcpActive, which has no visibility into this
        // in-flight cycle and can report an empty catalog moments before
        // the real discovery completes.
        let release: ((value: { success: true; availableModels: Array<{ modelId: string; name: string }>; currentModelId: string }) => void) | undefined
        acpProbeMock.runCursorAcpModelProbe.mockImplementation(() => {
            vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
            return new Promise((resolve) => {
                release = resolve
            })
        })

        const first = listCursorModels()
        const second = listCursorModels()

        // One cycle, not two -- the second call joined the first's in-flight
        // promise instead of taking the ACP-active bypass.
        expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(1)

        release?.({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        })
        const [firstResult, secondResult] = await Promise.all([first, second])
        expect(firstResult.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=true]'])
        expect(secondResult.availableModels?.map((row) => row.modelId)).toEqual(['composer-2.5[fast=true]'])
    })

    test('does not let a concurrent request for a different Cursor profile join this one\'s in-flight discovery', async () => {
        // The module-level in-flight promise used to be a single shared
        // slot with no profile check at all: ANY concurrent caller joined
        // whichever cycle was already running, regardless of its own
        // invoking cwd / CURSOR_CONFIG_DIR. listCursorModels is the picker
        // RPC's entry point, reachable by any session concurrently, so two
        // different profiles racing with no warm cache yet is ordinary, not
        // an edge case.
        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-a-'))
        const profileB = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-b-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            const releases: Array<(value: { success: true; availableModels: Array<{ modelId: string; name: string }>; currentModelId: string }) => void> = []
            acpProbeMock.runCursorAcpModelProbe.mockImplementation(() => new Promise((resolve) => {
                releases.push(resolve)
            }))

            process.env.CURSOR_CONFIG_DIR = profileA
            const forProfileA = listCursorModels()

            process.env.CURSOR_CONFIG_DIR = profileB
            const forProfileB = listCursorModels()

            // Two separate cycles, not one shared in-flight promise.
            expect(acpProbeMock.runCursorAcpModelProbe).toHaveBeenCalledTimes(2)

            releases[0]?.({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=true]'
            })
            releases[1]?.({
                success: true,
                availableModels: [{ modelId: 'gpt-5.6[fast=true]', name: 'gpt-5.6' }],
                currentModelId: 'gpt-5.6[fast=true]'
            })
            const [resultA, resultB] = await Promise.all([forProfileA, forProfileB])
            expect(resultA.currentModelId).toBe('composer-2.5[fast=true]')
            expect(resultB.currentModelId).toBe('gpt-5.6[fast=true]')
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
            rmSync(profileB, { recursive: true, force: true })
        }
    })

    test('does not leak one profile\'s warm in-memory catalog into a concurrent different-profile request', async () => {
        // The in-memory `cache` used by the ACP-active fallback branch (no
        // ACP snapshot, no disk envelope) used to be a single global object,
        // same class of bug as inflightByProfile above but for the warm READ
        // path instead of the cold-discovery dedup. A profile with no catalog
        // of its own would otherwise read back whatever profile's response
        // happened to be sitting in that shared slot.
        const profileA = mkdtempSync(join(tmpdir(), 'hapi-cursor-cache-profile-a-'))
        const profileB = mkdtempSync(join(tmpdir(), 'hapi-cursor-cache-profile-b-'))
        const previousConfigDir = process.env.CURSOR_CONFIG_DIR
        try {
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
                currentModelId: 'composer-2.5[fast=true]'
            })

            process.env.CURSOR_CONFIG_DIR = profileA
            const resultA = await listCursorModels()
            expect(resultA.currentModelId).toBe('composer-2.5[fast=true]')

            // Disk envelope gone (a fresh machine, or simply never written
            // for profile B) -- but profile A's in-memory entry is still
            // warm from the call above. isAgentAcpTransportActive simulates
            // the ACP-active branch, which falls through to the bare
            // in-memory cache when neither an ACP snapshot nor a disk
            // envelope is available.
            _resetSharedCursorModelsCacheForTests()
            vi.mocked(isAgentAcpTransportActive).mockReturnValue(true)
            process.env.CURSOR_CONFIG_DIR = profileB

            const resultB = await listCursorModels()
            expect(resultB.availableModels ?? []).toEqual([])
            expect(resultB.currentModelId ?? null).toBeNull()
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir
            rmSync(profileA, { recursive: true, force: true })
            rmSync(profileB, { recursive: true, force: true })
        }
    })
})

describe('listCursorModels without a Cursor install', () => {
    test('refuses to spawn a bare agent command when resolution fails', async () => {
        const previousPath = process.env.PATH
        try {
            process.env.PATH = (previousPath ?? '')
                .split(delimiter)
                .filter((dir) => dir.length > 0
                    && !existsSync(join(dir, 'agent'))
                    && !existsSync(join(dir, 'agent.cmd'))
                    && !existsSync(join(dir, 'agent.exe')))
                .join(delimiter)
            acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
                success: false,
                error: 'no wires'
            })

            const result = await listCursorModels()

            expect(spawnMock).not.toHaveBeenCalled()
            expect(result.success).toBe(false)
            expect(result.error).toContain('Cursor CLI executable could not be resolved')
        } finally {
            if (previousPath === undefined) delete process.env.PATH
            else process.env.PATH = previousPath
        }
    })
})
