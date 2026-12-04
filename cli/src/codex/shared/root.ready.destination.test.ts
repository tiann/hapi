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
    it('defers ready while a control refresh saves consumption for the next turn', async () => {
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
        const consumed = vi.fn();
        const session = {
            sessionId: 'sid', getMetadata: () => metadata, hubArchived: false,
            updateMetadata: (fn: (value: Metadata) => Metadata) => { metadata = fn(metadata); },
            updateAgentState: (fn: (value: AgentState) => AgentState) => { Object.assign(state, fn(state)); },
            keepAlive() {},
            onUserMessage: (callback: Parameters<ApiSessionClient['onUserMessage']>[0]) => { userMessage = callback; },
            onCancelQueuedMessage: () => {}, onRetryQueuedMessage: () => {}, onReconnect: () => {}, on() {},
            rpcHandlerManager: { registerHandler: (name: string, handler: (raw: unknown) => Promise<unknown>) => rpc.set(name, handler) },
            sendSessionEvent: events, sendAgentMessage: vi.fn(), emitSessionReady: vi.fn(),
            sendUserMessage() {}, emitMessagesConsumed: consumed, emitSteerIndeterminate: vi.fn(), syncNativeQueuedMessage() {},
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
        try {
            native.notify('turn/started', { threadId: 'thread', turn: { id: 't1', status: 'inProgress' } });
            await drain();
            userMessage?.({ role: 'user', content: { type: 'text', text: 'B' } }, 'b-1');
            await vi.waitFor(async () => expect(JSON.parse(await readFile(join(directory, 'sid.queue.json'), 'utf8')).entries['b-1']?.state).toBe('queued'));

            const queued = native.queue[0]!;
            native.queue = [];
            native.thread.turns = [
                { id: 't1', status: 'completed', items: [] },
                { id: 't2', status: 'inProgress', items: [{ id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input }] }
            ];

            const writeStarted = Promise.withResolvers<void>();
            const write = Promise.withResolvers<void>();
            renameMock.mockImplementationOnce(async (oldPath, newPath) => {
                writeStarted.resolve();
                await write.promise;
                return (actualRenameImpl ?? actualRename)(oldPath, newPath);
            });
            const refresh = vi.spyOn(root, 'refresh');
            const switchResult = expect(rpc.get(RPC_METHODS.Switch)!({})).rejects.toThrow('control_mode_not_applicable');
            try {
                await writeStarted.promise;
                native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
                // Completion has decided readiness by the time it joins the control refresh.
                await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
                expect(events).not.toHaveBeenCalledWith({ type: 'ready' });
                expect(consumed).not.toHaveBeenCalled();
            } finally {
                write.resolve();
                await switchResult;
                await drain();
            }

            expect(consumed).toHaveBeenCalledWith(['b-1'], expect.any(Object));
            native.thread.turns[1].status = 'completed';
            native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
            await drain();
            expect(events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        } finally { await root.close(false); await rm(directory, { recursive: true, force: true }); }
    });
});
