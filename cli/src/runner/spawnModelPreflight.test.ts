import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setCursorAcpModelsSnapshot } from '@/cursor/utils/cursorAcpModelsBridge';
import { _resetCursorModelsCacheForTests, listCursorModels, seedCursorModelsCache } from '@/modules/common/cursorModels';
import {
    captureCursorCatalogOriginIdentity,
    getResolvedCursorExecutableIdentity,
    readSharedCursorModelsCacheEnvelope,
    writeSharedCursorModelsCache,
    _resetCursorCatalogCaptureForTests,
    _setCursorCatalogCaptureCapturedAtForTests,
    _setOnSharedCursorModelsCacheReadForTests,
    _setSharedCursorModelsCacheCapturedAtForTests
} from '@/modules/common/cursorModelsSharedCache';
import { checkSpawnModel } from './spawnModelPreflight';

// Isolate the on-disk cursor-models cache to this file's own HAPI_HOME so
// parallel vitest workers don't race on the shared $HAPI_HOME/cache path.
const previousHapiHome = process.env.HAPI_HOME;
const testHapiHome = mkdtempSync(join(tmpdir(), 'hapi-spawn-model-preflight-'));
process.env.HAPI_HOME = testHapiHome;

function ageSharedCache(ageMs: number): void {
    const capturedAt = Date.now() - ageMs;
    const when = new Date(capturedAt);
    utimesSync(join(testHapiHome, 'cache', 'cursor-models.json'), when, when);
    _setSharedCursorModelsCacheCapturedAtForTests(capturedAt);
    _setCursorCatalogCaptureCapturedAtForTests(capturedAt);
}

function writeWindowsCursorPayload(installRoot: string, stamp = 'v1'): string {
    writeFileSync(join(installRoot, 'cursor-agent.ps1'), [
        '$scriptPath = Split-Path -parent $MyInvocation.MyCommand.Definition',
        'if (Test-Path "$scriptPath\\node.exe") {',
        '    & "$scriptPath\\node.exe" "$scriptPath\\index.js" $args',
        '    exit $LASTEXITCODE',
        '}',
        '$versionDir = Get-ChildItem -Path "$scriptPath\\versions" -Directory',
        '$nodePath = "$scriptPath\\versions\\$versionName\\node.exe"',
        '& "$nodePath" "$scriptPath\\versions\\$versionName\\index.js" $args',
        ''
    ].join('\n'));
    const payloadDir = join(installRoot, 'versions', '2026.01.01-aaaaaaa');
    mkdirSync(payloadDir, { recursive: true });
    writeFileSync(join(payloadDir, 'node.exe'), 'node');
    const indexJs = join(payloadDir, 'index.js');
    writeFileSync(indexJs, stamp);
    return indexJs;
}

function cursorAgentIdentityPath(agentPath: string): string {
    if (process.platform !== 'win32') {
        return join(agentPath, '..', 'index.js');
    }
    return join(agentPath, '..', 'versions', '2026.01.01-aaaaaaa', 'index.js');
}

function cursorAgentFixtureName(): string {
    if (process.platform !== 'win32') {
        return 'agent';
    }
    const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((entry) => entry.trim())
        .find((entry) => entry.toLowerCase() === '.cmd');
    return `agent${match ?? '.cmd'}`;
}

function writeCursorAgentFixture(dir: string): string {
    const windows = process.platform === 'win32';
    const path = join(dir, cursorAgentFixtureName());
    writeFileSync(path, windows ? '@echo off\r\npowershell -File "%~dp0cursor-agent.ps1" %*\r\n' : '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n');
    if (!windows) {
        chmodSync(path, 0o755);
        writeFileSync(join(dir, 'node'), 'node');
        writeFileSync(join(dir, 'index.js'), 'v1');
    } else {
        writeWindowsCursorPayload(dir);
    }
    return path;
}

function installFakeCursorAgent(): { path: string; restore: () => void } {
    const binDir = mkdtempSync(join(tmpdir(), 'hapi-fake-cursor-agent-'));
    const path = writeCursorAgentFixture(binDir);
    const previousPath = process.env.PATH;
    process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
    return {
        path,
        restore: () => {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(binDir, { recursive: true, force: true });
        }
    };
}

afterEach(() => {
    setCursorAcpModelsSnapshot(null);
    _resetCursorModelsCacheForTests();
});

afterAll(() => {
    if (previousHapiHome === undefined) delete process.env.HAPI_HOME;
    else process.env.HAPI_HOME = previousHapiHome;
    rmSync(testHapiHome, { recursive: true, force: true });
});

describe('checkSpawnModel', () => {
    it('rejects a Cursor model missing from the cached catalog (#1752)', () => {
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[thinking]' }, { modelId: 'gpt-5.1[reasoning=high]' }],
            currentModelId: 'composer-2.5[thinking]'
        });

        const result = checkSpawnModel('cursor', 'gpt-5');

        expect(result.ok).toBe(false);
        expect(result.ok === false && result.message).toContain("Model 'gpt-5' is not in the cursor model catalog");
        expect(result.ok === false && result.message).toContain('Accepted: gpt-5.1, composer-2.5');
    });

    it('accepts a model present in the cached catalog', () => {
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[thinking]' }],
            currentModelId: 'composer-2.5[thinking]'
        });

        expect(checkSpawnModel('cursor', 'composer-2.5[thinking]')).toEqual({ ok: true });
    });

    it('reads the on-disk shared catalog when no ACP snapshot is live', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(checkSpawnModel('cursor', 'composer-2.5')).toEqual({ ok: true });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);
        } finally {
            fake.restore();
        }
    });

    it('rejects a retired SKU family after a fresh capture drops that family', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[thinking]' },
                    { modelId: 'retired-family[thinking]' }
                ],
                currentModelId: 'composer-2.5[thinking]',
                cliModelSkus: [
                    { modelId: 'composer-2.5', name: 'Composer 2.5' },
                    { modelId: 'retired-family', name: 'Retired Family' }
                ]
            });
            expect(checkSpawnModel('cursor', 'retired-family').ok).toBe(true);

            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(readSharedCursorModelsCacheEnvelope()?.response.cliModelSkus?.map((row) => row.modelId) ?? [])
                .not.toContain('retired-family');
            expect(checkSpawnModel('cursor', 'retired-family').ok).toBe(false);
        } finally {
            fake.restore();
        }
    });

    it('allows a missing model when a fresh version 2 cache has no executable identity', () => {
        mkdirSync(join(testHapiHome, 'cache'), { recursive: true });
        writeFileSync(
            join(testHapiHome, 'cache', 'cursor-models.json'),
            JSON.stringify({
                version: 2,
                response: {
                    success: true,
                    availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                    currentModelId: 'composer-2.5[thinking]'
                }
            }),
            'utf8'
        );

        // Base-format caches cannot prove which Cursor binary produced them.
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
    });

    it('ignores a shared catalog older than the freshness bound', () => {
        seedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[thinking]' }],
            currentModelId: 'composer-2.5[thinking]'
        });
        // A catalog that predates a Cursor upgrade must not reject an id that is
        // now valid; the preflight goes dormant instead.
        ageSharedCache(2 * 24 * 60 * 60 * 1000);

        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
    });

    it('keeps catalog rejection when a workspace-relative PATH points at a different Cursor binary', () => {
        const runnerRoot = mkdtempSync(join(tmpdir(), 'hapi-cursor-runner-cwd-'));
        const spawnRoot = mkdtempSync(join(tmpdir(), 'hapi-cursor-spawn-cwd-'));
        const previousCwd = process.cwd();
        const previousPath = process.env.PATH;
        try {
            mkdirSync(join(runnerRoot, 'bin'), { recursive: true });
            mkdirSync(join(spawnRoot, 'bin'), { recursive: true });
            const runnerAgent = writeCursorAgentFixture(join(runnerRoot, 'bin'));
            const spawnAgent = writeCursorAgentFixture(join(spawnRoot, 'bin'));
            process.env.PATH = `bin${delimiter}${previousPath ?? ''}`;
            process.chdir(runnerRoot);
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            const upgraded = new Date(Date.now() + 5_000);
            utimesSync(spawnAgent, upgraded, upgraded);

            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: spawnRoot }).ok).toBe(false);
        } finally {
            process.chdir(previousCwd);
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(runnerRoot, { recursive: true, force: true });
            rmSync(spawnRoot, { recursive: true, force: true });
        }
    });

    it('keeps catalog rejection when only the workspace has a relative PATH Cursor binary', () => {
        const runnerRoot = mkdtempSync(join(tmpdir(), 'hapi-cursor-runner-fallback-'));
        const spawnRoot = mkdtempSync(join(tmpdir(), 'hapi-cursor-spawn-relpath-'));
        const fallbackRoot = mkdtempSync(join(tmpdir(), 'hapi-cursor-fallback-bin-'));
        const previousCwd = process.cwd();
        const previousPath = process.env.PATH;
        try {
            mkdirSync(join(spawnRoot, 'bin'), { recursive: true });
            const spawnAgent = writeCursorAgentFixture(join(spawnRoot, 'bin'));
            const fallbackAgent = writeCursorAgentFixture(fallbackRoot);
            process.env.PATH = `bin${delimiter}${fallbackRoot}`;
            process.chdir(runnerRoot);
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: spawnRoot }).ok).toBe(false);
        } finally {
            process.chdir(previousCwd);
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(runnerRoot, { recursive: true, force: true });
            rmSync(spawnRoot, { recursive: true, force: true });
            rmSync(fallbackRoot, { recursive: true, force: true });
        }
    });

    it('allows a missing model when the Cursor executable is newer than a still-fresh catalog', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            const upgraded = new Date(Date.now() + 5_000);
            utimesSync(cursorAgentIdentityPath(fake.path), upgraded, upgraded);

            // A catalog captured just before a Cursor upgrade must not reject a
            // model the new executable now accepts; the preflight goes dormant.
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('does not let an older session republish stamp the upgraded executable identity', () => {
        const fake = installFakeCursorAgent();
        try {
            expect(getResolvedCursorExecutableIdentity()).not.toBeNull();
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            const upgraded = new Date(Date.now() + 5_000);
            utimesSync(cursorAgentIdentityPath(fake.path), upgraded, upgraded);

            // Older live session republishes its pre-upgrade catalog after the
            // binary on disk has already changed.
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('keeps the ACP-start executable identity when the first catalog publish happens after an upgrade', () => {
        const fake = installFakeCursorAgent();
        try {
            expect(captureCursorCatalogOriginIdentity()).not.toBeNull();

            const upgraded = new Date(Date.now() + 5_000);
            utimesSync(cursorAgentIdentityPath(fake.path), upgraded, upgraded);

            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('still rejects a missing base when the Cursor executable is unchanged', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);
        } finally {
            fake.restore();
        }
    });

    it('does not renew freshness when the same ACP rows are republished', () => {
        const fake = installFakeCursorAgent();
        try {
            const catalog = {
                success: true as const,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            };
            seedCursorModelsCache(catalog);
            ageSharedCache(2 * 24 * 60 * 60 * 1000);
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });

            seedCursorModelsCache(catalog);

            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('lets a new capture with the same model rows refresh an expired catalog', () => {
        const fake = installFakeCursorAgent();
        try {
            const catalog = {
                success: true as const,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            };
            seedCursorModelsCache(catalog);
            ageSharedCache(2 * 24 * 60 * 60 * 1000);
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });

            _resetCursorCatalogCaptureForTests();
            seedCursorModelsCache(catalog);

            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);
        } finally {
            fake.restore();
        }
    });

    it('uses one shared snapshot for the trust check and the catalog rows', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[thinking]' },
                    { modelId: 'gpt-5.6[thinking]' }
                ],
                currentModelId: 'gpt-5.6[thinking]'
            });
            let torn = false;
            _setOnSharedCursorModelsCacheReadForTests(() => {
                if (torn) {
                    return;
                }
                torn = true;
                writeSharedCursorModelsCache({
                    success: true,
                    availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                    currentModelId: 'composer-2.5[thinking]'
                });
            });

            expect(checkSpawnModel('cursor', 'gpt-5.6')).toEqual({ ok: true });
        } finally {
            _setOnSharedCursorModelsCacheReadForTests(null);
            fake.restore();
        }
    });

    it('does not let a cache read renew the freshness of a stale catalog', async () => {
        // Fresh runner: cold in-process cache, shared file left over from before a
        // Cursor upgrade. Discovery may try a fresh capture; a failed refresh must
        // not stamp the leftover rows as current, or preflight would keep rejecting
        // models added since.
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5' }],
            currentModelId: 'composer-2.5'
        });
        ageSharedCache(2 * 24 * 60 * 60 * 1000);
        const staleCapturedAt = readSharedCursorModelsCacheEnvelope()?.capturedAt;
        const previousPath = process.env.PATH;
        try {
            process.env.PATH = '';
            await listCursorModels();
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }

        expect(readSharedCursorModelsCacheEnvelope()?.capturedAt).toBe(staleCapturedAt);
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
    });

    it('does not keep retired in-memory rows after a fresh disk catalog lands', async () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [
                    { modelId: 'composer-2.5[thinking]' },
                    { modelId: 'retired-family[thinking]' }
                ],
                currentModelId: 'composer-2.5[thinking]'
            });
            await listCursorModels();
            expect(checkSpawnModel('cursor', 'retired-family')).toEqual({ ok: true });

            _resetCursorCatalogCaptureForTests();
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(checkSpawnModel('cursor', 'retired-family').ok).toBe(false);
        } finally {
            fake.restore();
        }
    });

    it('allows any model when no catalog is cached', () => {
        expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
    });

    it('allows flavors without a cached catalog', () => {
        expect(checkSpawnModel('claude', 'claude-opus-5')).toEqual({ ok: true });
        expect(checkSpawnModel('codex', 'gpt-5')).toEqual({ ok: true });
    });

    it('fingerprints the Cursor binary selected by the runner HAPI_CURSOR_PATH on resume', () => {
        const pathAgent = installFakeCursorAgent();
        const selectedDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-runner-selected-'));
        const selected = writeCursorAgentFixture(selectedDir);
        const previousSelected = process.env.HAPI_CURSOR_PATH;
        try {
            process.env.HAPI_CURSOR_PATH = selected;
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(getResolvedCursorExecutableIdentity()?.path).toBe(selected);
            expect(getResolvedCursorExecutableIdentity()?.path).not.toBe(pathAgent.path);
            expect(checkSpawnModel('cursor', 'gpt-5', { resumeSessionId: 'cursor-native-id' })).toEqual({ ok: true });
        } finally {
            if (previousSelected === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousSelected;
            pathAgent.restore();
            rmSync(selectedDir, { recursive: true, force: true });
        }
    });

    it('does not reject a resume whose saved model is absent from the catalog', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });

            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);
            expect(checkSpawnModel('cursor', 'gpt-5', { resumeSessionId: 'cursor-native-id' })).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('allows a spawn with no model', () => {
        setCursorAcpModelsSnapshot({
            availableModels: [{ modelId: 'composer-2.5[thinking]' }],
            currentModelId: 'composer-2.5[thinking]'
        });

        expect(checkSpawnModel('cursor', undefined)).toEqual({ ok: true });
    });

    it('treats a malformed cached catalog as unknown instead of throwing', () => {
        const fake = installFakeCursorAgent();
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            const cachePath = join(testHapiHome, 'cache', 'cursor-models.json');
            const envelope = JSON.parse(readFileSync(cachePath, 'utf8')) as {
                response: { availableModels: unknown[] };
            };
            envelope.response.availableModels = [{}];
            writeFileSync(cachePath, JSON.stringify(envelope));

            expect(checkSpawnModel('cursor', undefined)).toEqual({ ok: true });
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            fake.restore();
        }
    });

    it('does not let a workspace-relative PATH binary satisfy Cursor catalog identity', () => {
        const trusted = mkdtempSync(join(tmpdir(), 'hapi-cursor-trusted-identity-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-cursor-workspace-identity-'));
        const previousCwd = process.cwd();
        const previousPath = process.env.PATH;
        const previousInvoked = process.env.HAPI_INVOKED_CWD;
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD;
        try {
            mkdirSync(join(trusted, 'bin'), { recursive: true });
            mkdirSync(join(workspace, 'bin'), { recursive: true });
            const trustedAgent = writeCursorAgentFixture(join(trusted, 'bin'));
            const workspaceAgent = writeCursorAgentFixture(join(workspace, 'bin'));
            process.env.PATH = `bin${delimiter}${previousPath ?? ''}`;
            process.env.HAPI_INVOKED_CWD = workspace;
            process.env.HAPI_CURSOR_RESOLVE_CWD = trusted;
            process.chdir(trusted);

            const identity = captureCursorCatalogOriginIdentity();
            expect(identity?.path).toBe(trustedAgent);

            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: workspace }).ok).toBe(false);
        } finally {
            process.chdir(previousCwd);
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (previousInvoked === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvoked;
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD;
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd;
            rmSync(trusted, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it('allows a missing model after a Cursor symlink switches to a same-mtime target', () => {
        if (process.platform === 'win32') {
            return;
        }
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-symlink-bin-'));
        const versions = mkdtempSync(join(tmpdir(), 'hapi-cursor-symlink-ver-'));
        const previousPath = process.env.PATH;
        try {
            const firstDir = join(versions, 'a');
            const secondDir = join(versions, 'b');
            mkdirSync(firstDir, { recursive: true });
            mkdirSync(secondDir, { recursive: true });
            const first = join(firstDir, 'agent');
            const second = join(secondDir, 'agent');
            const launcher = '#!/bin/sh\nSCRIPT_DIR="$(dirname "$0")"\nNODE_BIN="$SCRIPT_DIR/node"\nexec "$NODE_BIN" "$SCRIPT_DIR/index.js" "$@"\n';
            writeFileSync(first, launcher);
            writeFileSync(second, launcher);
            writeFileSync(join(firstDir, 'node'), 'node-a');
            writeFileSync(join(firstDir, 'index.js'), 'payload-a');
            writeFileSync(join(secondDir, 'node'), 'node-b');
            writeFileSync(join(secondDir, 'index.js'), 'payload-b');
            // $0-based launchers load the payload beside the invoked symlink.
            writeFileSync(join(binDir, 'node'), 'node-link');
            writeFileSync(join(binDir, 'index.js'), 'payload-link');
            chmodSync(first, 0o755);
            chmodSync(second, 0o755);
            const stamp = new Date('2026-01-01T00:00:00Z');
            utimesSync(first, stamp, stamp);
            utimesSync(second, stamp, stamp);
            const link = join(binDir, 'agent');
            symlinkSync(first, link);
            process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            rmSync(link);
            symlinkSync(second, link);
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(binDir, { recursive: true, force: true });
            rmSync(versions, { recursive: true, force: true });
        }
    });

    it('allows a missing model after a Windows launcher payload switches versions', () => {
        if (process.platform !== 'win32') {
            return;
        }
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-win-payload-'));
        const previousPath = process.env.PATH;
        try {
            writeCursorAgentFixture(binDir);
            process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            const upgradedDir = join(binDir, 'versions', '2026.02.01-bbbbbbb');
            mkdirSync(upgradedDir, { recursive: true });
            writeFileSync(join(upgradedDir, 'node.exe'), 'node');
            writeFileSync(join(upgradedDir, 'index.js'), 'v2');
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(binDir, { recursive: true, force: true });
        }
    });

    it('allows a missing model when the cached catalog belongs to another Cursor profile', () => {
        const fake = installFakeCursorAgent();
        const previousConfig = process.env.CURSOR_CONFIG_DIR;
        const otherProfile = mkdtempSync(join(tmpdir(), 'hapi-cursor-other-profile-'));
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);

            process.env.CURSOR_CONFIG_DIR = otherProfile;
            expect(checkSpawnModel('cursor', 'gpt-5')).toEqual({ ok: true });
        } finally {
            if (previousConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfig;
            fake.restore();
            rmSync(otherProfile, { recursive: true, force: true });
        }
    });

    it('rejects a missing Cursor model once a compiled workspace path exists', async () => {
        const fake = installFakeCursorAgent();
        const parent = mkdtempSync(join(tmpdir(), 'hapi-cursor-new-workspace-'));
        const workspace = join(parent, 'fresh');
        const projectPath = await import('@/projectPath');
        const compiled = vi.spyOn(projectPath, 'isBunCompiled').mockReturnValue(true);
        try {
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: workspace })).toEqual({ ok: true });
            mkdirSync(workspace, { recursive: true });
            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: workspace }).ok).toBe(false);
        } finally {
            compiled.mockRestore();
            fake.restore();
            rmSync(parent, { recursive: true, force: true });
        }
    });

    it('allows a missing model when a relative Cursor profile would resolve differently in the session child', () => {
        const fake = installFakeCursorAgent();
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-runner-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-cursor-profile-workspace-'));
        const previousCwd = process.cwd();
        const previousConfig = process.env.CURSOR_CONFIG_DIR;
        try {
            mkdirSync(join(runnerCwd, 'cursor-profile'), { recursive: true });
            process.chdir(runnerCwd);
            process.env.CURSOR_CONFIG_DIR = 'cursor-profile';
            seedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'composer-2.5[thinking]' }],
                currentModelId: 'composer-2.5[thinking]'
            });
            expect(checkSpawnModel('cursor', 'gpt-5').ok).toBe(false);
            expect(checkSpawnModel('cursor', 'gpt-5', { cwd: workspace })).toEqual({ ok: true });
        } finally {
            process.chdir(previousCwd);
            if (previousConfig === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfig;
            fake.restore();
            rmSync(runnerCwd, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });
});
