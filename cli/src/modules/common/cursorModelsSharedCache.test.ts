import { afterAll, afterEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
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
