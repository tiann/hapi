import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, rename as actualRename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata } from '@/api/types';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import { SharedCodexRoot, type RootHost } from './root';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';

type NativeTurn = { id: string; status: string; items: unknown[] };

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return { ...actual, rename: vi.fn(actual.rename) };
});
vi.mock('../codexAppServerClient', () => ({
    CodexAppServerClient: class {
        initialized = false;
        thread = { id: 'thread', turns: [] as NativeTurn[] };
        settings: Record<string, unknown> = { model: 'mock', collaborationMode: { mode: 'default' } };
        queue: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
        notify?: (method: string, params: unknown) => void;
        setNotificationHandler(handler: typeof this.notify) { this.notify = handler; }
        setTransportAbandonedHandler(_handler: (() => void) | null) {}
        setServerRequestHandler(_handler: (request: { id: string | number; method: string; params: unknown }) => void) {}
        async connect() {}
        async initialize() { this.initialized = true; }
        isInitialized() { return this.initialized; }
        async disconnect() { this.initialized = false; }
        async request(method: string, params: Record<string, unknown> = {}) {
            if (method === 'thread/read' || method === 'thread/resume') return { ...this.settings, thread: structuredClone(this.thread) };
            if (method === 'thread/list') return { data: [] };
            if (method === 'thread/queue/list') return { data: this.queue };
            if (method === 'thread/queue/update') {
                const entry = this.queue.find(item => item.id === params.queuedSubmissionId);
                if (!entry) throw new Error('queued submission not found');
                entry.input = params.input;
                return { queuedSubmission: entry };
            }
            if (method === 'thread/queue/add') {
                const entry = { id: `queued-${this.queue.length}`, clientUserMessageId: params.clientUserMessageId, input: params.input };
                this.queue.push(entry);
                return { queuedSubmission: entry };
            }
            if (method === 'thread/queue/delete') {
                const index = this.queue.findIndex(item => item.id === params.queuedSubmissionId);
                if (index >= 0) this.queue.splice(index, 1);
                return { deleted: index >= 0 };
            }
            throw new Error(`Unexpected request: ${method}`);
        }
    },
    isIndeterminateError: () => false
}));
vi.mock('../utils/buildHapiMcpBridge', () => ({ buildHapiMcpBridge: vi.fn(async () => ({
    mcpServers: {}, server: { stop() {} }
})) }));

afterEach(() => { vi.restoreAllMocks(); });

describe('ready events', () => {
    it('holds ready while a concurrent control-RPC refresh ledger write is open', async () => {
        const { rename } = await import('node:fs/promises');
        const renameMock = vi.mocked(rename);
        const actualRenameImpl = renameMock.getMockImplementation();
        const directory = await mkdtemp(join(tmpdir(), 'hapi-ready-'));
        const state: AgentState = { steeringActive: true };
        let metadata: Metadata = { path: directory, host: 'test', flavor: 'codex' };
        metadata.codexRuntime = { kind: 'attached', bindingId: '11111111-1111-4111-8111-111111111111', state: 'attached' };
        let userMessage: Parameters<ApiSessionClient['onUserMessage']>[0] | undefined;
        const rpc = new Map<string, (raw: unknown) => Promise<unknown>>();
        const events = vi.fn();
        const session = {
            sessionId: 'sid', getMetadata: () => metadata, hubArchived: false,
            updateMetadata: (fn: (value: Metadata) => Metadata) => { metadata = fn(metadata); },
            updateAgentState: (fn: (value: AgentState) => AgentState) => { Object.assign(state, fn(state)); },
            keepAlive() {},
            onUserMessage: (callback: Parameters<ApiSessionClient['onUserMessage']>[0]) => { userMessage = callback; },
            onCancelQueuedMessage: () => {}, onRetryQueuedMessage: () => {}, onReconnect: () => {}, on() {},
            rpcHandlerManager: { registerHandler: (name: string, handler: (raw: unknown) => Promise<unknown>) => rpc.set(name, handler) },
            sendSessionEvent: events, sendAgentMessage: vi.fn(), emitSessionReady: vi.fn(),
            sendUserMessage() {}, emitMessagesConsumed: vi.fn(), emitSteerIndeterminate: vi.fn(), syncNativeQueuedMessage() {},
            sendSessionDeath() {}, async flush() {}, close() {}
        } as unknown as ApiSessionClient;
        const root = new SharedCodexRoot({ session, sessionInfo: { agentState: state }, workingDirectory: directory } as SessionBootstrapResult, {
            directory, generation: 'test', endpoint: 'mock', settingsFor: () => undefined,
            create: async () => { throw new Error('Unexpected root creation'); },
            attached: true, end: async () => {}
        } satisfies RootHost);
        await root.prepare();
        await root.bind('thread', { model: 'mock', thread: { turns: [] } }, true);
        await root.activate();
        const native = root.client as unknown as {
            thread: { id: string; turns: NativeTurn[] };
            queue: Array<{ id: string; clientUserMessageId: string; input: unknown }>;
            notify(method: string, params: unknown): void;
        };
        const drain = () => (root as unknown as { notifications: Promise<void> }).notifications;
        const readyCalls = () => events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        try {
            userMessage?.({ role: 'user', content: { type: 'text', text: 'B' } }, 'b-1');
            await vi.waitFor(async () => expect(JSON.parse(await readFile(join(directory, 'sid.queue.json'), 'utf8')).entries['b-1']?.state).toBe('queued'));

            // The native drainer takes B out of the queue before reconciliation reads.
            native.queue = [];

            // Hold the ledger write open once the reconcile has moved B to unknown.
            let releaseWrite!: () => void;
            const writeGate = new Promise<void>(resolve => { releaseWrite = resolve; });
            let armed = true;
            renameMock.mockImplementation(async (oldPath, newPath) => {
                if (armed) await writeGate;
                return (actualRenameImpl ?? actualRename)(oldPath as never, newPath as never);
            });

            // Concurrent control-RPC refresh; not awaited. It must not resolve before the write.
            const rpcPromise = rpc.get(RPC_METHODS.Switch)!({}).catch(() => {});
            await vi.waitFor(() => expect(renameMock).toHaveBeenCalled());
            // Wait until reconciliation has moved B to unknown before processing A.
            const queue = (root as unknown as { queue: { state(id: string): string | undefined } }).queue;
            await vi.waitFor(() => expect(queue.state('b-1')).toBe('unknown'));

            // A's completion is processed while B's ledger write is open.
            native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
            // Let the serialized notification chain reach the readiness decision.
            await vi.waitFor(() => { expect(readyCalls()).toHaveLength(0); }, { timeout: 100 }).catch(() => {});
            expect(readyCalls()).toHaveLength(0);

            armed = false; releaseWrite();
            await rpcPromise; await drain();
        } finally { await root.close(false); await rm(directory, { recursive: true, force: true }); }
    });
});
