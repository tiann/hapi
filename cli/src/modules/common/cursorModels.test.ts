import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { setCursorAcpModelsSnapshot } from '@/cursor/utils/cursorAcpModelsBridge'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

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
    _resetCursorModelsCacheForTests,
    buildCursorModelsSeedPayload,
    listCursorModels,
    parseCursorModelsOutput,
    seedCursorModelsCache
} from './cursorModels';
import { checkSpawnModel } from '@/runner/spawnModelPreflight';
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
        expect(checkSpawnModel('cursor', 'grok-5')).toEqual({ ok: true })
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
        // The picker response alone is not the claim: spawn preflight reads
        // only the persisted on-disk envelope (getCachedCursorModelIds), not
        // this in-memory response. If the write path drops the family right
        // back out, the picker would offer a model spawn still rejects.
        expect(checkSpawnModel('cursor', 'grok-5')).toEqual({ ok: true });
        // An existing-family variant is the control: it already persisted
        // before this fix, so it proves the harness is live either way.
        expect(checkSpawnModel('cursor', 'gpt-5.5')).toEqual({ ok: true });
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
        expect(checkSpawnModel('cursor', 'grok-5')).toEqual({ ok: true })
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

        await listCursorModels();

        expect(readSharedCursorModelsCache()?.availableModels?.map((row) => row.modelId)).toEqual([
            'composer-2.5[fast=false]'
        ])
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5')
        // The identity gate must also apply to what gets PERSISTED as
        // provenance, not just the immediate in-memory response -- otherwise
        // grok-5 would come back on the very next write or enrichment cycle
        // even though it was correctly excluded from this one's response.
        expect(readSharedCursorModelsCacheEnvelope()?.liveDiscoveredFamilyBases ?? []).not.toContain('grok-5')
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

    test('does not relabel an older ACP catalog with a later SKU probe identity', async () => {
        const fake = installFakeCursorAgent()
        try {
            acpProbeMock.runCursorAcpModelProbe.mockImplementation(async () => {
                const upgraded = new Date(Date.now() + 5_000)
                utimesSync(cursorAgentIdentityPath(fake.path), upgraded, upgraded)
                return {
                    success: true,
                    availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
                    currentModelId: 'composer-2.5[fast=true]'
                }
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

            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore()
        }
    });

    test('keeps a family discovered by a warm picker request available to an immediate spawn', async () => {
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
        expect(checkSpawnModel('cursor', 'grok-5')).toEqual({ ok: true });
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

    test('keeps a runner-discovered model available to spawn preflight when the best-effort disk write fails', async () => {
        // Simulate the write silently failing (disk full, permissions) after
        // discovery already succeeded -- writeSharedCursorModelsCache swallows
        // the throw internally, same as a real failure would.
        _setOnBeforeSharedCursorModelsCacheRenameForTests(() => {
            throw new Error('simulated disk write failure');
        });
        acpProbeMock.runCursorAcpModelProbe.mockResolvedValue({
            success: true,
            availableModels: [{ modelId: 'gpt-5.6[fast=false]', name: 'gpt-5.6' }],
            currentModelId: 'gpt-5.6[fast=false]'
        });

        await listCursorModels();

        // The write really did fail -- otherwise this would not be testing
        // the in-memory fallback at all.
        expect(readSharedCursorModelsCache()).toBeNull();
        expect(checkSpawnModel('cursor', 'gpt-5.6')).toEqual({ ok: true });
        // An empty/unknown catalog is also never rejecting (see
        // spawnModelPreflight's own doc comment), so the first assertion
        // alone would pass even without the in-memory fallback. Only a
        // non-empty, trusted catalog rejects an id that was never
        // discovered -- that's what proves the fallback populated it rather
        // than preflight just going dormant on an empty list.
        expect(checkSpawnModel('cursor', 'never-discovered-at-all').ok).toBe(false);
    });

    test('keeps a newer in-memory discovery available to spawn preflight when disk still trusts an older capture', async () => {
        // The disk envelope stays trusted (same identity, fresh age) even
        // after the next write fails -- it is just stale, not untrusted.
        // Preflight must not only ever fall back to in-memory evidence when
        // disk has NO trusted envelope at all; a model this process just
        // confirmed, that a still-valid but older disk envelope never saw,
        // needs the same treatment. A pre-existing trusted envelope routes
        // listCursorModels straight into enrichment of that envelope (no
        // fresh ACP probe at all), so the new family has to come from the
        // CLI slug probe, bare (no variant suffix, no parameterized gate).
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]', name: 'gpt-5.5' }],
            currentModelId: 'gpt-5.5[context=272k,reasoning=medium,fast=false]'
        })

        _setOnBeforeSharedCursorModelsCacheRenameForTests(() => {
            throw new Error('simulated disk write failure')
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
        }))

        await listCursorModels()

        // The write really did fail -- disk still has no record of grok-5.
        expect(readSharedCursorModelsCache()?.cliModelSkus?.map((row) => row.modelId) ?? []).not.toContain('grok-5')
        expect(checkSpawnModel('cursor', 'grok-5').ok).toBe(true)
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
        expect(checkSpawnModel('cursor', 'retired-family').ok).toBe(false)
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
        expect(checkSpawnModel('cursor', 'retired-family').ok).toBe(true)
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
        // Old rows dated to the upgraded binary would reject a model the
        // upgrade added. Identity mismatch must leave spawn fail-open.
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true })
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
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true })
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
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true })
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
