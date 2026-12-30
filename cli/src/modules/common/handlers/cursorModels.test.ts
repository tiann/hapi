import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, rm } from 'fs/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { _resetAgentCliGuardForTests } from '@/agent/backends/acp/agentCliGuard';
import {
    _resetCursorModelsCacheForTests,
    seedCursorModelsCache
} from '../cursorModels';
import {
    _resetSharedCursorModelsCacheForTests,
    getCursorCatalogProfileDir,
    writeSharedCursorModelsCache
} from '../cursorModelsSharedCache';
import { registerCursorModelHandlers } from './cursorModels';

async function createTempHapiHome(): Promise<string> {
    const path = join(tmpdir(), `hapi-cursor-rpc-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await mkdir(path, { recursive: true });
    return path;
}

describe('listCursorModels machine RPC handler', () => {
    let testHome: string;
    let savedHapiHome: string | undefined;
    let rpc: RpcHandlerManager;

    beforeEach(async () => {
        savedHapiHome = process.env.HAPI_HOME;
        testHome = await createTempHapiHome();
        process.env.HAPI_HOME = testHome;
        _resetCursorModelsCacheForTests();
        _resetSharedCursorModelsCacheForTests();
        _resetAgentCliGuardForTests();

        rpc = new RpcHandlerManager({ scopePrefix: 'machine-test' });
        registerCursorModelHandlers(rpc, testHome);
    });

    afterEach(async () => {
        _resetCursorModelsCacheForTests();
        _resetSharedCursorModelsCacheForTests();
        _resetAgentCliGuardForTests();
        if (savedHapiHome === undefined) {
            delete process.env.HAPI_HOME;
        } else {
            process.env.HAPI_HOME = savedHapiHome;
        }
        await rm(testHome, { recursive: true, force: true });
    });

    async function listViaRpc(): Promise<{
        success: boolean;
        availableModels?: Array<{ modelId: string; name?: string }>;
        currentModelId?: string | null;
    }> {
        const raw = await rpc.handleRequest({
            method: `machine-test:${RPC_METHODS.ListCursorModels}`,
            params: '{}'
        });
        return JSON.parse(raw) as {
            success: boolean;
            availableModels?: Array<{ modelId: string; name?: string }>;
            currentModelId?: string | null;
        };
    }

    it('returns shared on-disk ACP catalog while cross-process ACP lock is held', async () => {
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        seedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'stale-cli-sku' }],
            currentModelId: 'stale-cli-sku'
        });
        writeSharedCursorModelsCache({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        });

        const result = await listViaRpc();

        expect(result).toEqual({
            success: true,
            availableModels: [{ modelId: 'composer-2.5[fast=true]', name: 'composer-2.5' }],
            currentModelId: 'composer-2.5[fast=true]'
        });
    });

    it('returns empty list when ACP lock is held but no shared cache exists yet', async () => {
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        const result = await listViaRpc();

        expect(result).toEqual({
            success: true,
            availableModels: [],
            currentModelId: null
        });
    });

    it('resolves a relative CURSOR_CONFIG_DIR against the workingDirectory this handler was registered with, not this process\'s own invoked cwd', async () => {
        // registerCursorModelHandlers used to discard workingDirectory
        // entirely and have listCursorModels re-derive getInvokedCwd()
        // internally -- the same information every sibling handler
        // (registerFileHandlers, registerBashHandlers, etc.) already
        // receives and uses. A session-scoped registration (apiSession.ts
        // passes session.path) must resolve a relative CURSOR_CONFIG_DIR
        // against THAT directory, not this process's own ambient
        // HAPI_INVOKED_CWD/process.cwd() -- otherwise the session's own ACP
        // backend (which does use session.path) publishes under a different
        // profile than this RPC handler reads from.
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const previousPath = process.env.PATH;
        const sessionDir = join(testHome, 'session-workspace');
        const ambientDir = join(testHome, 'ambient-invoked-cwd');
        mkdirSync(join(sessionDir, 'cursor-home'), { recursive: true });
        mkdirSync(join(ambientDir, 'cursor-home'), { recursive: true });
        process.env.HAPI_INVOKED_CWD = ambientDir;
        process.env.CURSOR_CONFIG_DIR = 'cursor-home';
        // Blanked so getResolvedCursorExecutableIdentity()/resolveCursorLaunchCommand()
        // deterministically find nothing, regardless of whatever Cursor
        // install happens to be on this host's own real PATH -- this test
        // is about profile resolution, not executable identity.
        process.env.PATH = '';

        try {
            const sessionProfile = getCursorCatalogProfileDir({ cwd: sessionDir });
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'session-scoped-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'session-scoped-sentinel[fast=true]'
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: sessionProfile }
            });

            const sessionRpc = new RpcHandlerManager({ scopePrefix: 'session-test' });
            registerCursorModelHandlers(sessionRpc, sessionDir);
            const raw = await sessionRpc.handleRequest({
                method: `session-test:${RPC_METHODS.ListCursorModels}`,
                params: '{}'
            });
            const result = JSON.parse(raw) as { success: boolean; availableModels?: Array<{ modelId: string }>; currentModelId?: string | null };

            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'session-scoped-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'session-scoped-sentinel[fast=true]'
            });
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
    });

    it('uses a validated client-supplied cwd over the registered workingDirectory when a workspace policy allows it', async () => {
        // Dimension: distinct from the test above, which is about a
        // SESSION-scoped registration (no policy at all) resolving against
        // its own fixed workingDirectory. This one is the MACHINE-scoped
        // case -- New Session's selected workspace, passed as data.cwd,
        // must win over the registration's own workingDirectory once a
        // workspace policy confirms it, not be silently discarded the way
        // it was before this fix (the RPC request carried no cwd field at
        // all).
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        const selectedWorkspace = join(testHome, 'selected-workspace');
        mkdirSync(join(selectedWorkspace, 'cursor-home'), { recursive: true });

        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousPath = process.env.PATH;
        process.env.CURSOR_CONFIG_DIR = 'cursor-home';
        // Blanked for the same reason as the test above: deterministic null
        // executable identity regardless of whatever happens to be on PATH.
        process.env.PATH = '';
        try {
            const selectedProfile = getCursorCatalogProfileDir({ cwd: selectedWorkspace });
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'selected-workspace-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'selected-workspace-sentinel[fast=true]'
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: selectedProfile }
            });

            const policyRpc = new RpcHandlerManager({ scopePrefix: 'machine-policy-test' });
            registerCursorModelHandlers(policyRpc, testHome, {
                resolveForCheck: async (path) => path,
                isWithinBrowseRoots: () => true
            });
            const raw = await policyRpc.handleRequest({
                method: `machine-policy-test:${RPC_METHODS.ListCursorModels}`,
                params: JSON.stringify({ cwd: selectedWorkspace })
            });
            const result = JSON.parse(raw) as {
                success: boolean;
                availableModels?: Array<{ modelId: string }>;
                currentModelId?: string | null;
            };

            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'selected-workspace-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'selected-workspace-sentinel[fast=true]'
            });
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
    });

    it('falls back to the registered workingDirectory when the client-supplied cwd does not exist yet', async () => {
        // Dimension distinct from the policy-rejection test below: this cwd
        // PASSES containment (isWithinBrowseRoots true) but hasn't been
        // created on disk yet -- New Session allows picking a directory
        // that will be created at launch. resolveForCheck tolerates this
        // (walks up to the nearest existing ancestor, joins the missing
        // tail back on), which is correct for classifying containment but
        // wrong for trusting as a probe cwd: Cursor's own ACP process
        // cannot start in a directory that doesn't exist, leaving the
        // picker empty on a cold machine.
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        const notYetCreatedWorkspace = join(testHome, 'not-yet-created-workspace');
        mkdirSync(join(testHome, 'cursor-home'), { recursive: true });

        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousPath = process.env.PATH;
        process.env.CURSOR_CONFIG_DIR = 'cursor-home';
        process.env.PATH = '';
        try {
            const workingDirProfile = getCursorCatalogProfileDir({ cwd: testHome });
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'workingdir-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'workingdir-sentinel[fast=true]'
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: workingDirProfile }
            });

            const policyRpc = new RpcHandlerManager({ scopePrefix: 'machine-missing-dir-test' });
            registerCursorModelHandlers(policyRpc, testHome, {
                resolveForCheck: async (path) => path,
                isWithinBrowseRoots: () => true
            });
            const raw = await policyRpc.handleRequest({
                method: `machine-missing-dir-test:${RPC_METHODS.ListCursorModels}`,
                params: JSON.stringify({ cwd: notYetCreatedWorkspace })
            });
            const result = JSON.parse(raw) as {
                success: boolean;
                availableModels?: Array<{ modelId: string }>;
                currentModelId?: string | null;
            };

            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'workingdir-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'workingdir-sentinel[fast=true]'
            });
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
    });

    it('falls back to the registered workingDirectory when the client-supplied cwd fails the workspace policy', async () => {
        // The counterpart check: a cwd the policy rejects (outside the
        // machine's configured workspace roots) must NOT be trusted --
        // falls back to workingDirectory exactly as if no cwd were supplied
        // at all, not silently browse wherever the client asks.
        mkdirSync(join(testHome, 'locks', 'agent-acp-active'), { recursive: true });
        writeFileSync(join(testHome, 'locks', 'agent-acp-active', 'pid'), String(process.pid));

        const outsideWorkspace = join(testHome, 'outside-workspace');
        mkdirSync(join(outsideWorkspace, 'cursor-home'), { recursive: true });
        mkdirSync(join(testHome, 'cursor-home'), { recursive: true });

        const previousConfigDir = process.env.CURSOR_CONFIG_DIR;
        const previousPath = process.env.PATH;
        process.env.CURSOR_CONFIG_DIR = 'cursor-home';
        process.env.PATH = '';
        try {
            const workingDirProfile = getCursorCatalogProfileDir({ cwd: testHome });
            writeSharedCursorModelsCache({
                success: true,
                availableModels: [{ modelId: 'workingdir-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'workingdir-sentinel[fast=true]'
            }, {
                capture: { capturedAt: Date.now(), cursorExecutable: null, cursorProfile: workingDirProfile }
            });

            const policyRpc = new RpcHandlerManager({ scopePrefix: 'machine-reject-test' });
            registerCursorModelHandlers(policyRpc, testHome, {
                resolveForCheck: async (path) => path,
                isWithinBrowseRoots: () => false
            });
            const raw = await policyRpc.handleRequest({
                method: `machine-reject-test:${RPC_METHODS.ListCursorModels}`,
                params: JSON.stringify({ cwd: outsideWorkspace })
            });
            const result = JSON.parse(raw) as {
                success: boolean;
                availableModels?: Array<{ modelId: string }>;
                currentModelId?: string | null;
            };

            expect(result).toEqual({
                success: true,
                availableModels: [{ modelId: 'workingdir-sentinel[fast=true]', name: 'sentinel' }],
                currentModelId: 'workingdir-sentinel[fast=true]'
            });
        } finally {
            if (previousConfigDir === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousConfigDir;
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
    });
});
