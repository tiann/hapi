import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSessionClient } from '@/api/apiSession';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import { SharedCodexRoot, type RootHost } from './root';
import { resetPeerToolsForTests } from '@/modules/common/peerTools';

vi.mock('../codexAppServerClient', () => ({
    CodexAppServerClient: class {
        initialized = false;
        setNotificationHandler() {}
        setTransportAbandonedHandler() {}
        setServerRequestHandler() {}
        async connect() {}
        async initialize() { this.initialized = true; }
        isInitialized() { return this.initialized; }
        async disconnect() { this.initialized = false; }
        async request() { return {}; }
    },
    isIndeterminateError: () => false
}));
vi.mock('../utils/buildHapiMcpBridge', () => ({ buildHapiMcpBridge: vi.fn(async () => ({
    mcpServers: { hapi: { command: 'hapi', args: ['mcp'], tools: {} } }, server: { stop() {} }
})) }));

const original = process.env.HAPI_DISABLE_PEER_TOOLS;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    if (original === undefined) delete process.env.HAPI_DISABLE_PEER_TOOLS;
    else process.env.HAPI_DISABLE_PEER_TOOLS = original;
    resetPeerToolsForTests();
});

async function makeRoot(peerToolsDisabled: boolean | undefined) {
    const directory = await mkdtemp(join(tmpdir(), 'hapi-root-peer-'));
    const session = {
        sessionId: 'sid', peerToolsDisabled,
        getMetadata: () => ({}), updateMetadata() {}, updateAgentState() {}, keepAlive() {},
        onUserMessage() {}, onCancelQueuedMessage() {}, onRetryQueuedMessage() {}, onReconnect() {},
        on() {}, rpcHandlerManager: { registerHandler() {} },
        sendSessionEvent() {}, sendAgentMessage() {}, emitSessionReady() {}, sendUserMessage() {},
        emitMessagesConsumed() {}, emitSteerIndeterminate() {}, syncNativeQueuedMessage() {},
        sendSessionDeath() {}, async flush() {}, close() {}
    } as unknown as ApiSessionClient;
    const root = new SharedCodexRoot({ session, sessionInfo: { agentState: {} }, workingDirectory: directory } as SessionBootstrapResult, {
        directory, generation: 'test', endpoint: 'mock', settingsFor: () => undefined,
        create: async () => { throw new Error('no'); },
        end: async () => {}
    } satisfies RootHost);
    cleanups.push(async () => { await root.close(false); await rm(directory, { recursive: true, force: true }); });
    await root.prepare();
    return root;
}

/**
 * The real root, over a mocked app server: what the per-root shell policy and the prompt say about the peer
 * tools for a session whose switch is on or off, and what a machine-level variable does to that.
 */
describe('SharedCodexRoot peer-tools shell policy', () => {
    it('pins HAPI_DISABLE_PEER_TOOLS=1 into the root shell policy when the session snapshot is disabled', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        const root = await makeRoot(true);
        const config = root.config({});
        expect((config.config as Record<string, unknown>)['shell_environment_policy.set.HAPI_DISABLE_PEER_TOOLS']).toBe('1');
        expect(String(config.developerInstructions)).toContain('are disabled on this machine');
    });

    it('adds nothing for an enabled session and advertises the inspect steer', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        const root = await makeRoot(false);
        const config = root.config({});
        expect((config.config as Record<string, unknown>)['shell_environment_policy.set.HAPI_DISABLE_PEER_TOOLS']).toBeUndefined();
        expect(String(config.developerInstructions)).toContain('functions.hapi__inspect_peer');
    });

    it('lets a machine-level "0" beat a disabled snapshot (no pin, steer on)', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '0';
        const root = await makeRoot(true);
        const config = root.config({});
        expect((config.config as Record<string, unknown>)['shell_environment_policy.set.HAPI_DISABLE_PEER_TOOLS']).toBeUndefined();
        expect(String(config.developerInstructions)).toContain('functions.hapi__inspect_peer');
    });

    it('lets a machine-level "1" beat an enabled snapshot (no pin needed: inherits)', async () => {
        process.env.HAPI_DISABLE_PEER_TOOLS = '1';
        const root = await makeRoot(false);
        const config = root.config({});
        expect((config.config as Record<string, unknown>)['shell_environment_policy.set.HAPI_DISABLE_PEER_TOOLS']).toBeUndefined();
        expect(String(config.developerInstructions)).not.toContain('functions.hapi__inspect_peer');
    });

    it('freshParams for a /new child also carries the per-root peer answer', async () => {
        delete process.env.HAPI_DISABLE_PEER_TOOLS;
        const disabled = await makeRoot(true);
        expect(String(disabled.freshParams().developerInstructions)).toContain('are disabled on this machine');
    });
});
