import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState, Metadata } from '@/api/types';
import type { SessionBootstrapResult } from '@/agent/sessionFactory';
import { registerSkillsHandlers } from '@/modules/common/handlers/skills';
import * as skills from '@/modules/common/skills';
import { SharedCodexRoot, latestCompletedForkCutoff, type RootHost } from './root';
import { createRootArchive } from './archive';
import { codexPlanProposalId } from './plan';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { asyncQuestionsForItem } from './asyncQuestions';
import { CodexAppServerClient } from '../codexAppServerClient';
import { buildHapiMcpBridge } from '../utils/buildHapiMcpBridge';

type NativeTurn = { id: string; status: string; items: unknown[] };
type NativeRequest = { id: string | number; method: string; params: unknown };

vi.mock('../codexAppServerClient', () => ({
    CodexAppServerClient: class {
        initialized = false;
        thread = { id: 'thread', turns: [] as NativeTurn[] };
        settings: Record<string, unknown> = { model: 'mock', collaborationMode: { mode: 'default' } };
        queue: Array<{ id: string; clientUserMessageId: unknown; input: unknown }> = [];
        notify?: (method: string, params: unknown) => void;
        abandoned?: () => void;
        serverRequest?: (request: NativeRequest) => void;
        responses: Array<{ id: string | number; result: unknown }> = [];
        gate?: (method: string) => Promise<void> | undefined;
        setNotificationHandler(handler: typeof this.notify) { this.notify = handler; }
        setTransportAbandonedHandler(handler: (() => void) | null) { this.abandoned = handler ?? undefined; }
        setServerRequestHandler(handler: (request: NativeRequest) => void) { this.serverRequest = handler; }
        respond(id: string | number, result: unknown) { this.responses.push({ id, result }); }
        async connect() {}
        async initialize() { this.initialized = true; }
        isInitialized() { return this.initialized; }
        listSkills = vi.fn<CodexAppServerClient['listSkills']>();
        async disconnect() { this.initialized = false; }
        async request(method: string, params: Record<string, unknown> = {}) {
            const gate = this.gate?.(method);
            if (gate) await gate;
            if (method === 'thread/read' || method === 'thread/resume') return { ...this.settings, thread: structuredClone(this.thread) };
            if (method === 'thread/list') return { data: [] };
            if (method === 'thread/queue/list') return { data: this.queue };
            if (method === 'thread/settings/update') {
                this.settings = { ...this.settings, ...params };
                this.notify?.('thread/settings/updated', { threadId: 'thread', threadSettings: this.settings });
                return {};
            }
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
            if (method === 'thread/goal/get') return { goal: { status: 'active' } };
            if (method === 'thread/compact/start') return {};
            throw new Error(`Unexpected request: ${method}`);
        }
    },
    isIndeterminateError: () => false
}));
vi.mock('../utils/buildHapiMcpBridge', () => ({ buildHapiMcpBridge: vi.fn(async () => ({
    mcpServers: {}, server: { stop() {} }
})) }));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
    try { for (const cleanup of cleanups.splice(0)) await cleanup(); }
    finally { vi.useRealTimers(); }
});

async function fixture(opts?: { hubArchived?: boolean; end?: RootHost['end']; confirmPendingArchive?: RootHost['confirmPendingArchive']; create?: RootHost['create'];
    attached?: boolean; beforeSubscribe?: RootHost['beforeSubscribe']; validateHistory?: RootHost['validateHistory']; initialState?: AgentState;
    resumeSettings?: Record<string, unknown>; metadata?: Partial<Metadata>; turns?: NativeTurn[]; metadataFlushed?: boolean }) {
    const directory = await mkdtemp(join(tmpdir(), 'hapi-shared-root-'));
    let state: AgentState = opts?.initialState ?? { steeringActive: true };
    let metadata: Metadata = { path: directory, host: 'test', flavor: 'codex', ...opts?.metadata };
    if (opts?.attached) metadata.codexRuntime = { kind: 'attached', bindingId: '11111111-1111-4111-8111-111111111111', state: 'attached' };
    let reconnect: (() => void) | null = null;
    let userMessage: Parameters<ApiSessionClient['onUserMessage']>[0] | undefined;
    let cancelMessage: Parameters<ApiSessionClient['onCancelQueuedMessage']>[0] | undefined;
    let retryMessage: Parameters<ApiSessionClient['onRetryQueuedMessage']>[0] | undefined;
    const updateState = vi.fn((fn: (value: AgentState) => AgentState) => { state = fn(state); });
    const rpc = new Map<string, (raw: unknown) => Promise<unknown>>();
    const send = vi.fn();
    const events = vi.fn();
    const consumed = vi.fn();
    const uncertain = vi.fn();
    const sessionReady = vi.fn();
    const hubArchivedListeners: Array<() => void> = [];
    const session = {
        sessionId: 'sid', getMetadata: () => metadata,
        hubArchived: opts?.hubArchived ?? false,
        updateMetadata: (fn: (value: Metadata) => Metadata) => { metadata = fn(metadata); },
        updateAgentState: updateState, keepAlive() {},
        onUserMessage: (callback: Parameters<ApiSessionClient['onUserMessage']>[0]) => { userMessage = callback; },
        onCancelQueuedMessage: (callback: Parameters<ApiSessionClient['onCancelQueuedMessage']>[0]) => { cancelMessage = callback; },
        onRetryQueuedMessage: (callback: Parameters<ApiSessionClient['onRetryQueuedMessage']>[0]) => { retryMessage = callback; },
        onReconnect: (fn: (() => void) | null) => { reconnect = fn; },
        on(event: string, listener: () => void) {
            if (event === 'hub-archived') hubArchivedListeners.push(listener);
        },
        rpcHandlerManager: { registerHandler: (name: string, handler: (raw: unknown) => Promise<unknown>) => rpc.set(name, handler) },
        sendSessionEvent: events, sendAgentMessage: send, emitSessionReady: sessionReady,
        sendUserMessage() {}, emitMessagesConsumed: consumed, emitSteerIndeterminate: uncertain, syncNativeQueuedMessage() {},
        sendSessionDeath() {}, async flush() {}, async flushMetadata() { return opts?.metadataFlushed ?? true; }, close() {}
    } as unknown as ApiSessionClient;
    registerSkillsHandlers(session.rpcHandlerManager, directory);
    const end = opts?.end ?? (async () => { throw new Error('Unexpected root archive'); });
    const root = new SharedCodexRoot({ session, sessionInfo: { agentState: state }, workingDirectory: directory } as SessionBootstrapResult, {
        directory, generation: 'test', endpoint: 'mock', settingsFor: () => undefined,
        create: opts?.create ?? (async () => { throw new Error('Unexpected root creation'); }),
        attached: opts?.attached, beforeSubscribe: opts?.beforeSubscribe, validateHistory: opts?.validateHistory,
        end, confirmPendingArchive: opts?.confirmPendingArchive
    } satisfies RootHost);
    cleanups.push(async () => { await root.close(false); await rm(directory, { recursive: true, force: true }); });
    await root.prepare();
    if (opts?.turns) (root.client as unknown as { thread: { turns: NativeTurn[] } }).thread.turns = opts.turns;
    await root.bind('thread', { model: 'mock', thread: { turns: [] }, ...opts?.resumeSettings }, opts?.attached ?? false);
    const native = root.client as unknown as {
        initialized: boolean;
        thread: { id: string; turns: NativeTurn[] };
        queue: Array<{ id: string; clientUserMessageId: string; input: unknown }>;
        notify(method: string, params: unknown): void;
        abandoned(): void;
        serverRequest(request: NativeRequest): void;
        responses: Array<{ id: string | number; result: unknown }>;
        gate?: (method: string) => Promise<void> | undefined;
    };
    return {
session, root, native, rpc, send, events, consumed, uncertain, sessionReady,
        ledger: async () => JSON.parse(await readFile(join(directory, 'sid.queue.json'), 'utf8')),
        cancel: (id: string) => cancelMessage?.(id),
        retry: (id: string) => retryMessage?.(id),
        submit: (text: string, id: string) => userMessage?.({ role: 'user', content: { type: 'text', text } }, id), metadata: () => metadata, state: () => state, updateState,
        drain: () => (root as unknown as { notifications: Promise<void> }).notifications,
        reconnect: () => reconnect?.(),
        emitHubArchived: () => { for (const listener of hubArchivedListeners) listener(); },
        hubArchivedListenerCount: () => hubArchivedListeners.length,
        end,
    };
}

async function loseDeleteResponse(f: Awaited<ReturnType<typeof fixture>>, id: string) {
    const request = f.root.client.request.bind(f.root.client);
    const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
        const response = await request(method, params);
        if (method === 'thread/queue/delete') throw new Error('Delete response lost');
        return response as never;
    });
    try { await expect(f.cancel(id)).resolves.toBe('indeterminate'); }
    finally { spy.mockRestore(); }
}

describe('ready events', () => {
    it('waits for pending native input before announcing the final completed turn', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('next turn', 'next-turn');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));

        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'first', status: 'completed' } });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const queued = f.native.queue.pop()!;
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'second', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'second', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('announces ready after the last queued prompt is canceled before it starts', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('next turn', 'next-turn');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'first', status: 'completed' } });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        await expect(f.cancel('next-turn')).resolves.toBe(true);
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('announces ready on later turns after a lost delete response', async () => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        await loseDeleteResponse(f, 'b-1');
        expect(f.native.queue).toHaveLength(0);
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        for (const id of ['t2', 't3']) {
            const turn = { id, status: 'inProgress', items: [] };
            f.native.thread.turns.push(turn);
            f.native.notify('turn/started', { threadId: 'thread', turn });
            await f.drain();
            turn.status = 'completed';
            f.native.notify('turn/completed', { threadId: 'thread', turn });
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            f.events.mockClear();
        }
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        expect(f.consumed).not.toHaveBeenCalled();
    });

    it('announces ready after desktop deletion of the last queued prompt with no later turn', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        await f.drain();

        expect(f.native.queue).toHaveLength(0);
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        expect(f.consumed).not.toHaveBeenCalled();
    });

    it.each([
        { outcome: 'the native history stays behind', fail: false },
        { outcome: 'a history read fails', fail: true }
    ])('announces ready when $outcome after the desktop deletes the last queued prompt', async ({ fail }) => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const request = f.root.client.request.bind(f.root.client);
        const history = vi.fn();
        const staleRead = Promise.withResolvers<void>();
        const releaseStaleRead = Promise.withResolvers<void>();
        let staleReadParked = false;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                history();
                if (!staleReadParked) {
                    staleReadParked = true;
                    staleRead.resolve();
                    await releaseStaleRead.promise;
                }
                if (fail) throw new Error('History timed out');
                return { thread: { id: 'thread', turns: [] } } as never;
            }
            return request(method, params) as never;
        });
        try {
            f.native.queue = [];
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await f.drain();
            await staleRead.promise;
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            releaseStaleRead.resolve();
            // The spent retry budget must not strand the owed push.
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect(history).toHaveBeenCalledTimes(2);
        } finally {
            releaseStaleRead.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('announces ready once when the queue list rejects during fail-open', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list') throw new Error('Queue list unavailable');
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            // The spent retry budget must not strand the owed push.
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally { spy.mockRestore(); }
    });

    it('keeps ready silent when the ledger still holds queued input and the queue list rejects', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const root = f.root as unknown as { failOpenReady: (check: unknown) => Promise<void> };
        const failOpen = vi.spyOn(root, 'failOpenReady');
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list') throw new Error('Queue list unavailable');
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            await vi.waitFor(() => expect(failOpen).toHaveBeenCalled());
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            expect((await f.ledger()).entries['b-1']?.state).toBe('queued');
        } finally { spy.mockRestore(); }
    });

    it('suppresses the fail-open ready when a destination turn turns pending and the queue list rejects', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const parked = Promise.withResolvers<void>();
        const releaseQueueList = Promise.withResolvers<void>();
        let listCalls = 0;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                return { thread: { id: 'thread', turns: [] } } as never;
            }
            if (method === 'thread/queue/list') {
                listCalls += 1;
                if (listCalls === 1 || listCalls === 2) throw new Error('Queue list unavailable');
                if (listCalls === 3) {
                    parked.resolve();
                    await releaseQueueList.promise;
                    throw new Error('Queue list unavailable');
                }
            }
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            await parked.promise;
            // The drainer takes the uncertain input into a later turn while the
            // fail-open queue read is parked.
            f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
                id: 'input', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
            } });
            await f.drain();
            releaseQueueList.resolve();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            // The parked read rejects after the destination became pending, so
            // the catch path must not announce.
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            // The destination turn owns the owed push and announces it once.
            const t2 = { id: 't2', status: 'completed', items: [] };
            f.native.thread.turns.push(t2);
            f.native.notify('turn/completed', { threadId: 'thread', turn: t2 });
            await f.drain();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally {
            releaseQueueList.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('waits for a destination turn that becomes pending while the fail-open queue read is parked', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const parked = Promise.withResolvers<void>();
        const releaseQueueList = Promise.withResolvers<void>();
        let listCalls = 0;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                return { thread: { id: 'thread', turns: [] } } as never;
            }
            if (method === 'thread/queue/list') {
                listCalls += 1;
                if (listCalls === 1 || listCalls === 2) throw new Error('Queue list unavailable');
                if (listCalls === 3) {
                    parked.resolve();
                    await releaseQueueList.promise;
                }
            }
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            await parked.promise;
            // The drainer takes the uncertain input into a later turn while the
            // fail-open queue read is parked.
            f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
                id: 'input', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
            } });
            await f.drain();
            releaseQueueList.resolve();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            // The destination turn owns the owed push and announces it once.
            const t2 = { id: 't2', status: 'completed', items: [] };
            f.native.thread.turns.push(t2);
            f.native.notify('turn/completed', { threadId: 'thread', turn: t2 });
            await f.drain();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally {
            releaseQueueList.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('keeps a stale readiness check silent when a newer turn starts first', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const request = f.root.client.request.bind(f.root.client);
        const history = vi.fn();
        const staleRead = Promise.withResolvers<void>();
        const releaseStaleRead = Promise.withResolvers<void>();
        let staleReadParked = false;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                history();
                if (!staleReadParked) {
                    staleReadParked = true;
                    staleRead.resolve();
                    await releaseStaleRead.promise;
                }
                return { thread: { id: 'thread', turns: [] } } as never;
            }
            return request(method, params) as never;
        });
        try {
            f.native.queue = [];
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await f.drain();
            await staleRead.promise;

            // A newer turn starts while the stale check still reads history.
            const second = { id: 't2', status: 'inProgress', items: [] };
            f.native.thread.turns.push(second);
            f.native.notify('turn/started', { threadId: 'thread', turn: second });
            await f.drain();
            releaseStaleRead.resolve();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            // The newer turn owns the owed push and announces it once.
            second.status = 'completed';
            f.native.notify('turn/completed', { threadId: 'thread', turn: second });
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally {
            releaseStaleRead.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('does not fail open when the ledger still holds queued input but the native queue is empty', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        f.native.queue = [];

        const root = f.root as unknown as {
            readyOwed: boolean;
            readyCheck: { liveTurnId?: string; revision: number; retried?: boolean; checking?: boolean; checkAgain?: boolean };
            turnRevision: number;
            pendingDestinations: Set<string>;
            failOpenReady(check: unknown): Promise<void>;
        };
        root.readyOwed = true;
        root.readyCheck = { revision: root.turnRevision, retried: true };

        await root.failOpenReady(root.readyCheck);

        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        expect((await f.ledger()).entries['b-1']?.state).toBe('queued');
    });

    it('does not fail open when a queued ledger entry appears after the drain sample', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');

        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();

        const request = f.root.client.request.bind(f.root.client);
        const history = vi.fn();
        const parkedHistory = Promise.withResolvers<void>();
        const releaseHistory = Promise.withResolvers<void>();
        const historyResumed = Promise.withResolvers<void>();
        let historyParked = false;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                history();
                if (!historyParked) {
                    historyParked = true;
                    parkedHistory.resolve();
                    await releaseHistory.promise;
                    historyResumed.resolve();
                }
                return { thread: { id: 'thread', turns: [] } } as never;
            }
            return request(method, params) as never;
        });
        try {
            f.native.queue = [];
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await f.drain();
            await parkedHistory.promise;

            const root = f.root as unknown as {
                readyCheck?: { retried?: boolean };
                queue: { entries: Record<string, { state: string; input: unknown[] }> };
            };
            if (root.readyCheck) root.readyCheck.retried = true;
            root.queue.entries['b-1'].state = 'queued';

            releaseHistory.resolve();
            await historyResumed.promise;
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        } finally {
            releaseHistory.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('does not fail open when queued input appears while the fail-open queue read is parked', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');
        f.native.queue = [];

        const root = f.root as unknown as {
            readyOwed: boolean;
            readyCheck: { liveTurnId?: string; revision: number; retried?: boolean; checking?: boolean; checkAgain?: boolean };
            turnRevision: number;
            failOpenReady(check: unknown): Promise<void>;
            queue: { entries: Record<string, { state: string; input: unknown[]; nativeId?: string }> };
        };
        root.readyOwed = true;
        root.readyCheck = { revision: root.turnRevision, retried: true };

        const request = f.root.client.request.bind(f.root.client);
        const parked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list') {
                parked.resolve();
                await release.promise;
                return { data: [] } as never;
            }
            return request(method, params) as never;
        });
        try {
            const pending = root.failOpenReady(root.readyCheck);
            await parked.promise;
            root.queue.entries['b-1'] = { state: 'queued', input: [{ type: 'text', text: 'B' }], nativeId: 'queued-b' };
            f.native.queue = [{ id: 'queued-b', clientUserMessageId: 'b-1', input: [{ type: 'text', text: 'B' }] }];
            release.resolve();
            await pending;
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        } finally {
            release.resolve();
            spy.mockRestore();
        }
    });

    it('announces ready when the queue list is empty and only an unknown ledger entry remains', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');

        const c = { id: 'c', status: 'completed', items: [] };
        // No terminal native turn in history: the drain must fail open, not announce from history.
        f.native.thread.turns = [];
        f.native.notify('turn/completed', { threadId: 'thread', turn: c });
        await f.drain();

        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
    });

    it('holds ready while a destination turn was already pending before the drain sample', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'completed', items: [] };
        f.native.thread.turns = [t1];

        const root = f.root as unknown as {
            readyOwed: boolean;
            readyCheck: { liveTurnId?: string; revision: number; retried?: boolean; checking?: boolean; checkAgain?: boolean };
            turnRevision: number;
            pendingDestinations: Set<string>;
            checkReadinessDrain(check: unknown): Promise<string>;
        };
        root.readyOwed = true;
        root.pendingDestinations.add('t2');
        root.readyCheck = { liveTurnId: 't1', revision: root.turnRevision, retried: true };

        const outcome = await root.checkReadinessDrain(root.readyCheck);

        expect(outcome).toBe('holding');
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        expect(root.pendingDestinations.has('t2')).toBe(true);
    });

    it('does not announce ready before a destination turn starts when queue removal precedes turn start', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        await new Promise<void>(resolve => setImmediate(resolve));
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const t2 = { id: 't2', status: 'completed', items: [] };
        f.native.thread.turns.push(t2);
        f.native.notify('turn/started', { threadId: 'thread', turn: t2 });
        f.native.notify('turn/completed', { threadId: 'thread', turn: t2 });
        await f.drain();
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
    });

    it('announces ready once after a pending destination completes when the drain saw it before sampling', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'completed', items: [] };
        f.native.thread.turns = [t1];

        const root = f.root as unknown as {
            readyOwed: boolean;
            readyCheck: { liveTurnId?: string; revision: number; retried?: boolean; checking?: boolean; checkAgain?: boolean };
            turnRevision: number;
            pendingDestinations: Set<string>;
            checkReadinessDrain(check: unknown): Promise<string>;
        };
        root.readyOwed = true;
        root.pendingDestinations.add('t2');
        root.readyCheck = { liveTurnId: 't1', revision: root.turnRevision, retried: true };

        await root.checkReadinessDrain(root.readyCheck);
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        expect(root.pendingDestinations.has('t2')).toBe(true);

        const t2 = { id: 't2', status: 'completed', items: [] };
        f.native.thread.turns.push(t2);
        f.native.notify('turn/completed', { threadId: 'thread', turn: t2 });
        await f.drain();
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
    });

    it('reconnect preserves a destination whose turn has not started yet', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        // Queue removal commits the input to t2 before t2's turn/started arrives.
        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        // History still only shows terminal t1; t2 has not started yet.
        f.native.thread.turns = [t1];
        await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
        await f.drain();
        await new Promise<void>(resolve => setImmediate(resolve));
        await f.drain();

        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        const t2 = { id: 't2', status: 'completed', items: [] };
        f.native.thread.turns = [t1, t2];
        f.native.notify('turn/started', { threadId: 'thread', turn: t2 });
        f.native.notify('turn/completed', { threadId: 'thread', turn: t2 });
        await f.drain();
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
    });

    it('retires a stale destination when a later live turn completes after the destination never completed', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        // Commit the queued input to t2, but t2 never completes.
        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        // t2 disappears without a turn/completed; a later live turn t3 starts and completes.
        const t3 = { id: 't3', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1, t3];
        f.native.notify('turn/started', { threadId: 'thread', turn: t3 });
        t3.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t3 });
        await f.drain();

        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(false);
    });

    it('announces ready once when the idle check reads the pending destination itself as terminal', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'completed', items: [] };
        f.native.thread.turns = [t1];

        const root = f.root as unknown as {
            readyOwed: boolean;
            readyCheck: { liveTurnId?: string; revision: number; retried?: boolean; checking?: boolean; checkAgain?: boolean };
            turnRevision: number;
            pendingDestinations: Set<string>;
            checkReadinessDrain(check: unknown): Promise<string>;
        };
        root.readyOwed = true;
        root.pendingDestinations.add('t1');
        root.readyCheck = { liveTurnId: 't1', revision: root.turnRevision, retried: true };

        const outcome = await root.checkReadinessDrain(root.readyCheck);

        expect(outcome).toBe('announced');
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        expect(root.pendingDestinations.has('t1')).toBe(false);
    });

    it('announces ready once when a held destination and a later turn both finished offline and lazy reconnect reads only the later turn', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        const t2 = { id: 't2', status: 'completed', items: [
            { id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }] }
        ] };
        const t3 = { id: 't3', status: 'completed', items: [] };
        f.native.thread.turns = [t1, t2, t3];

        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') {
                return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            }
            if (method === 'thread/turns/list') {
                const p = params as { cursor?: string; sortDirection?: string; limit?: number };
                if (p.sortDirection === 'desc' && !p.cursor) return { data: [structuredClone(t3)], nextCursor: 'older' } as never;
                if (p.cursor === 'older') return { data: [structuredClone(t2), structuredClone(t1)], nextCursor: undefined } as never;
                return { data: [], nextCursor: undefined } as never;
            }
            return request(method, params) as never;
        });
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        try {
            f.native.initialized = false;
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            await f.drain();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally {
            spy.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('keeps a pending destination held when no history page contains it', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        f.native.thread.turns = [t1];
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') {
                return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            }
            if (method === 'thread/turns/list') {
                const p = params as { cursor?: string; sortDirection?: string; limit?: number };
                if (p.sortDirection === 'desc' && !p.cursor) return { data: [structuredClone(t1)], nextCursor: 'older' } as never;
                if (p.cursor === 'older') return { data: [], nextCursor: undefined } as never;
                return { data: [], nextCursor: undefined } as never;
            }
            return request(method, params) as never;
        });
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        try {
            f.native.initialized = false;
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);
        } finally {
            spy.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('keeps a pending destination held on a legacy server without paginated history', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        f.native.thread.turns = [t1];
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') {
                return { thread: { id: 'thread', turns: [structuredClone(t1)] } } as never;
            }
            if (method === 'thread/turns/list') throw new Error('unsupported method');
            return request(method, params) as never;
        });
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        try {
            f.native.initialized = false;
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);
        } finally {
            spy.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('fails open with one ready and completes reconnect when the older history walk fails', async () => {
        const f = await fixture();
        await f.root.activate();
        const t1 = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [t1];
        f.native.notify('turn/started', { threadId: 'thread', turn: t1 });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        t1.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: t1 });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: 'b-1', content: [{ type: 'text', text: 'B' }]
        } });
        await f.drain();
        expect((await f.ledger()).entries['b-1']?.state).toBe('consumed');
        expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(true);

        f.native.thread.turns = [t1];
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') {
                return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            }
            if (method === 'thread/turns/list') {
                const p = params as { cursor?: string; sortDirection?: string; limit?: number };
                if (p.sortDirection === 'desc' && !p.cursor) return { data: [structuredClone(t1)], nextCursor: 'older' } as never;
                if (p.cursor === 'older') throw new Error('history page unavailable');
                return { data: [], nextCursor: undefined } as never;
            }
            return request(method, params) as never;
        });
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        try {
            f.native.initialized = false;
            await expect((f.root as unknown as { reconnect(): Promise<void> }).reconnect()).resolves.toBeUndefined();
            await f.drain();
            await new Promise<void>(resolve => setImmediate(resolve));
            await f.drain();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect((f.root as unknown as { pendingDestinations: Set<string> }).pendingDestinations.has('t2')).toBe(false);
        } finally {
            spy.mockRestore();
            vi.unstubAllEnvs();
        }
    });

    it('announces ready after reconnect when the last queued prompt was deleted while disconnected', async () => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.queue = [];

        await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
        await f.drain();

        expect(f.native.queue).toHaveLength(0);
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        expect(f.consumed).not.toHaveBeenCalled();
    });

    it.each([
        { scenario: 'the next turn finished while offline', status: 'completed' },
        { scenario: 'the earlier completion was buffered behind the next start', status: 'failed', buffered: true },
        { scenario: 'the first reconnect still saw the next turn running', status: 'interrupted', running: true },
        { scenario: 'only the latest offline completion is visible', status: 'completed', lazy: true },
        { scenario: 'a later input must be canceled after reconnect', status: 'completed', queued: true }
    ])('settles owed ready when $scenario', async ({ status, buffered, running, lazy, queued }) => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        if (!buffered) await f.drain();

        const input = f.native.queue.pop()!;
        const next = { id: 't2', status: 'inProgress', items: [
            { id: 'input-b', type: 'userMessage', clientId: input.clientUserMessageId, content: input.input }
        ] };
        f.native.thread.turns.push(next);
        f.native.notify('turn/started', { threadId: 'thread', turn: next });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        if (queued) {
            f.submit('C', 'c-1');
            await vi.waitFor(async () => expect((await f.ledger()).entries['c-1']?.state).toBe('queued'));
        }

        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (lazy && method === 'thread/read') {
                return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            }
            if (lazy && method === 'thread/turns/list') return { data: [structuredClone(next)], nextCursor: 'older' } as never;
            return request(method, params) as never;
        });
        const disconnect = () => { f.native.initialized = false; };
        const reconnect = () => (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
        if (lazy) vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        try {
            disconnect();
            if (running) {
                await reconnect();
                expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
                disconnect();
            }
            next.status = status;
            await reconnect();
            if (queued) {
                expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
                await expect(f.cancel('c-1')).resolves.toBe(true);
            }
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect(f.consumed).toHaveBeenCalledWith(['b-1'], { steered: undefined });

            disconnect();
            await reconnect();
            f.native.notify('turn/completed', { threadId: 'thread', turn: next });
            await f.drain();
            expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        } finally {
            spy.mockRestore();
            if (lazy) vi.unstubAllEnvs();
        }
    });

    it('settles owed ready when a buffered completion creates the obligation after reconnect', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('Removed', 'removed-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['removed-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'removed-1');

        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));

        const buffered = Promise.withResolvers<void>();
        const root = f.root as unknown as {
            notification(method: string, params: unknown, model?: string, receivedAt?: number): Promise<void>;
            reconnect(): Promise<void>;
        };
        const notification = root.notification.bind(root);
        const spy = vi.spyOn(root, 'notification').mockImplementation(async (...args) => {
            if (args[0] === 'turn/completed') await buffered.promise;
            await notification(...args);
        });
        try {
            first.status = 'completed';
            f.native.notify('turn/completed', { threadId: 'thread', turn: first });
            const input = f.native.queue.pop()!;
            const next = { id: 't2', status: 'inProgress', items: [
                { id: 'input-b', type: 'userMessage', clientId: input.clientUserMessageId, content: input.input }
            ] };
            f.native.notify('turn/started', { threadId: 'thread', turn: next });
            f.native.initialized = false;
            next.status = 'completed';
            f.native.thread.turns.push(next);
            await root.reconnect();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            expect(f.consumed).toHaveBeenCalledWith(['b-1'], { steered: undefined });

            buffered.resolve();
            await f.drain();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect((await f.ledger()).entries['removed-1'].state).toBe('unknown');
        } finally {
            buffered.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('announces a buffered interruption after reconnect', async () => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const bInput = f.native.queue.pop()!;
        const second = { id: 't2', status: 'inProgress', items: [
            { id: 'input-b', type: 'userMessage', clientId: bInput.clientUserMessageId, content: bInput.input }
        ] };
        f.native.thread.turns.push(second);
        f.native.notify('turn/started', { threadId: 'thread', turn: second });
        await f.drain();

        // C stays in the paused native queue while the interrupted turn is settled.
        f.submit('C', 'c-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['c-1']?.state).toBe('queued'));

        const buffered = Promise.withResolvers<void>();
        const root = f.root as unknown as {
            notification(method: string, params: unknown, model?: string, receivedAt?: number): Promise<void>;
            reconnect(): Promise<void>;
        };
        const notification = root.notification.bind(root);
        const spy = vi.spyOn(root, 'notification').mockImplementation(async (...args) => {
            const turn = (args[1] as { turn?: { id?: string } }).turn;
            if (args[0] === 'turn/completed' && turn?.id === second.id) await buffered.promise;
            await notification(...args);
        });
        try {
            second.status = 'interrupted';
            f.native.notify('turn/completed', { threadId: 'thread', turn: second });
            f.native.initialized = false;
            await root.reconnect();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            buffered.resolve();
            await f.drain();
            expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        } finally {
            buffered.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('announces ready after reconnect when a refresh started before disconnect read a still-running turn', async () => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        const input = f.native.queue.pop()!;
        const next = { id: 't2', status: 'inProgress', items: [
            { id: 'input-b', type: 'userMessage', clientId: input.clientUserMessageId, content: input.input }
        ] };
        f.native.thread.turns.push(next);
        f.native.notify('turn/started', { threadId: 'thread', turn: next });
        await f.drain();

        const held = Promise.withResolvers<void>();
        const request = f.root.client.request.bind(f.root.client);
        let heldQueueList = false;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list' && !heldQueueList) {
                heldQueueList = true;
                await held.promise;
            }
            return request(method, params) as never;
        });
        try {
            const refresh = f.root.refresh();
            await vi.waitFor(() => expect(heldQueueList).toBe(true));

            f.native.initialized = false;
            next.status = 'completed';

            const reconnect = (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            held.resolve();
            await refresh;
            await reconnect;
            await f.drain();

            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally {
            held.resolve();
            spy.mockRestore();
        }
    });

    it('keeps compaction status when the readiness probe sees a dequeue before the live handler runs', async () => {
        const f = await fixture();
        await f.root.activate();
        const first = { id: 't1', status: 'inProgress', items: [] };
        f.native.thread.turns = [first];
        f.native.notify('turn/started', { threadId: 'thread', turn: first });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));

        f.native.queue = [];
        first.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: first });
        await f.drain();
        await new Promise(resolve => setTimeout(resolve, 50));

        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        await f.drain();
        const second = { id: 't2', status: 'inProgress', items: [] };
        f.native.thread.turns.push(second);
        f.native.notify('turn/started', { threadId: 'thread', turn: second });
        f.native.notify('item/started', { threadId: 'thread', turnId: 't2', item: { id: 'compact-b', type: 'contextCompaction' } });
        await f.drain();

        expect(f.state().codexCompactionPendingMessageIds).toEqual(['b-1']);
    });

    it.each(['request failed', 'history lagged'])('retries the final ready check when %s', async outcome => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const history = vi.fn();
        let firstHistoryRead = true;
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                history();
                if (firstHistoryRead) {
                    firstHistoryRead = false;
                    if (outcome === 'request failed') throw new Error('History timed out');
                    return { thread: { id: 'thread', turns: [] } } as never;
                }
            }
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(1));
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
            if (outcome === 'history lagged') f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect(history).toHaveBeenCalledTimes(2);
            expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        } finally { spy.mockRestore(); }
    });

    it('resamples the queue when a refresh reconciles during the history retry', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        f.native.thread.turns = [c];
        const request = f.root.client.request.bind(f.root.client);
        const history = vi.fn();
        const retryRead = Promise.withResolvers<void>();
        const releaseRetryRead = Promise.withResolvers<void>();
        const historyReads: Array<() => Promise<{ thread: { id: string; turns: unknown[] } }>> = [
            async () => ({ thread: { id: 'thread', turns: [] } }),
            async () => {
                retryRead.resolve();
                await releaseRetryRead.promise;
                return { thread: { id: 'thread', turns: [] } };
            },
        ];
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read' && (params as { includeTurns: boolean }).includeTurns) {
                history();
                const next = historyReads.shift();
                if (next) return next() as never;
            }
            return request(method, params) as never;
        });
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await f.drain();
            await vi.waitFor(() => expect(history).toHaveBeenCalledTimes(1));
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            // The retry's history read is in flight. A hub reconnect reconciles
            // the still-empty queue before the retry can release its sample.
            await retryRead.promise;
            await f.root.refresh();
            releaseRetryRead.resolve();
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
            expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        } finally {
            releaseRetryRead.resolve();
            await f.drain();
            spy.mockRestore();
        }
    });

    it('rechecks stale holds when a confirmed cancellation empties the queue', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');
        const c = { id: 'c', status: 'inProgress', items: [] };
        f.native.thread.turns = [c];
        f.native.notify('turn/started', { threadId: 'thread', turn: c });
        f.submit('D', 'd-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['d-1']?.state).toBe('queued'));

        c.status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: c });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });
        await expect(f.cancel('d-1')).resolves.toBe(true);
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        expect((await f.ledger()).entries['b-1'].state).toBe('unknown');
        expect(f.native.queue).toHaveLength(0);
    });

    it('reads the newest turn metadata without delaying queue mutations or a newer failed turn', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        await loseDeleteResponse(f, 'b-1');

        const c = { id: 'c', status: 'completed', items: [] };
        const pageStarted = vi.fn();
        const page = Promise.withResolvers<void>();
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            if (method === 'thread/turns/list') {
                pageStarted(params);
                await page.promise;
                return { data: [c] } as never;
            }
            return request(method, params) as never;
        });
        let mutation: Promise<unknown> | undefined;
        const projected = vi.fn();
        try {
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await vi.waitFor(() => expect(pageStarted).toHaveBeenCalledTimes(1));
            mutation = f.root.nativeQueueMutation('thread/queue/add', {
                threadId: 'thread', clientUserMessageId: 'e-1', input: [{ type: 'text', text: 'E' }]
            });
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'd', status: 'inProgress' } });
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'd', status: 'failed' } });
            void f.drain().then(projected);
            await vi.waitFor(() => {
                expect(f.native.queue).toHaveLength(1);
                expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
                expect(projected).toHaveBeenCalledOnce();
            });
            expect(pageStarted).toHaveBeenCalledExactlyOnceWith({
                threadId: 'thread', sortDirection: 'desc', itemsView: 'notLoaded', limit: 1
            });
        } finally {
            page.resolve();
            await mutation;
            await f.drain();
            spy.mockRestore();
        }
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('announces ready for an id-less completion even while input is queued', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('next turn', 'next-turn');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        expect((await f.ledger()).entries['next-turn'].state).toBe('queued');
    });

    it('retires the active destination on an id-less completion', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));

        const queued = f.native.queue.pop()!;
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        await f.drain();
        expect(f.consumed).toHaveBeenCalledWith(['b-1'], { steered: undefined });

        f.native.notify('turn/completed', { threadId: 'thread', turn: { status: 'completed' } });
        // The next start can reach the transport before the fallback is projected.
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't3', status: 'inProgress' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });

        f.events.mockClear();
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't3', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('keeps unmatched dequeues when a queue-change read spans two turns', async () => {
        const f = await fixture();
        await f.root.activate();
        const a = { id: 'native-a', clientUserMessageId: 'a-1', input: [{ type: 'text', text: 'A' }] };
        const b = { id: 'native-b', clientUserMessageId: 'b-1', input: [{ type: 'text', text: 'B' }] };
        f.native.queue = [a, b];
        await f.root.refresh();

        const listStarted = Promise.withResolvers<void>();
        const list = Promise.withResolvers<void>();
        f.native.gate = method => {
            if (method !== 'thread/queue/list') return;
            listStarted.resolve();
            return list.promise;
        };
        try {
            f.native.queue.shift();
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await listStarted.promise;
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't1', status: 'inProgress' } });
            f.native.notify('item/completed', { threadId: 'thread', turnId: 't1', item: {
                id: 'input-a', type: 'userMessage', clientId: a.clientUserMessageId, content: a.input
            } });
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
            f.native.queue.shift();
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        } finally {
            list.resolve();
        }
        await f.drain();
        expect(f.consumed).toHaveBeenCalledWith(['a-1'], { steered: undefined });
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
            id: 'input-b', type: 'userMessage', clientId: b.clientUserMessageId, content: b.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('retires a destination during native reconnect only when history confirms its completion', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));

        const queued = f.native.queue.pop()!;
        const item = { id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input };
        const turn = { id: 't2', status: 'inProgress', items: [item] };
        f.native.thread.turns = [turn];
        f.native.notify('turn/started', { threadId: 'thread', turn });
        f.native.notify('item/completed', { threadId: 'thread', turnId: turn.id, item });
        await f.drain();

        const reconnect = () => (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
        await reconnect();
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        turn.status = 'completed';
        await reconnect();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't3', status: 'inProgress' } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't3', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('announces ready when a newer turn completes after truncated reconnect history', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        const queued = f.native.queue.pop()!;
        const item = { id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input };
        const b = { id: 't2', status: 'inProgress', items: [item] };
        f.native.thread.turns = [b];
        f.native.notify('turn/started', { threadId: 'thread', turn: b });
        f.native.notify('item/completed', { threadId: 'thread', turnId: b.id, item });
        await f.drain();
        expect(f.consumed).toHaveBeenCalledWith(['b-1'], { steered: undefined });

        f.submit('C', 'c-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['c-1']?.state).toBe('queued'));
        const next = f.native.queue.pop()!;
        b.status = 'completed';
        const c = { id: 't3', status: 'inProgress', items: [
            { id: 'input-c', type: 'userMessage', clientId: next.clientUserMessageId, content: next.input }
        ] };
        f.native.thread.turns.push(c);
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            if (method === 'thread/turns/list') {
                const page = params as { sortDirection?: string; limit?: number };
                if (page.sortDirection === 'desc' && page.limit === 1) {
                    return { data: [structuredClone(c)], nextCursor: 'older' } as never;
                }
                return { data: structuredClone(f.native.thread.turns) } as never;
            }
            return request(method, params) as never;
        });
        try {
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            expect(spy).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ limit: 1 }));
            expect(f.consumed).toHaveBeenCalledWith(['c-1'], { steered: undefined });
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            c.status = 'completed';
            f.native.notify('turn/completed', { threadId: 'thread', turn: c });
            await vi.waitFor(() => expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' }));
        } finally { spy.mockRestore(); vi.unstubAllEnvs(); }
    });

    it('waits for a dequeued queued prompt to finish instead of announcing ready at the earlier completion', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('next turn', 'next-turn');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const queued = structuredClone(f.native.queue[0]!);

        // The engine dequeues the confirmed prompt before the queue-change
        // reconciliation reads the native queue, so the read only proves the
        // prompt left the queue.
        f.native.queue = [];
        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        await vi.waitFor(() => expect(f.uncertain).toHaveBeenCalledWith(expect.arrayContaining(['next-turn'])));
        expect((await f.ledger()).entries['next-turn'].state).toBe('unknown');

        f.native.thread.turns = [
            { id: 't1', status: 'completed', items: [] },
            { id: 't2', status: 'inProgress', items: [] }
        ];
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('keeps the dequeue an attached turn-start refresh observed until the next turn completes', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        f.submit('next turn', 'next-turn');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const queued = structuredClone(f.native.queue[0]!);

        // The attached turn-start handler refreshes while the running turn is
        // still finishing; delay that refresh's queue read until the engine
        // has dequeued the confirmed prompt, so the read only proves the
        // prompt left the queue.
        let release!: () => void;
        const queueRead = new Promise<void>(resolve => { release = resolve; });
        let gateQueueReads = false;
        const original = f.root.client.request.bind(f.root.client);
        const request = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list' && gateQueueReads) await queueRead;
            return original(method, params);
        });
        try {
            gateQueueReads = true;
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
            f.native.queue = [];
            gateQueueReads = false;
            release();
            await vi.waitFor(() => expect(f.uncertain).toHaveBeenCalledWith(expect.arrayContaining(['next-turn'])));
            expect((await f.ledger()).entries['next-turn'].state).toBe('unknown');

            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
            await f.drain();
            expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

            f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
                id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
            } });
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
            await f.drain();
            expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        } finally { request.mockRestore(); }
    });

    it('does not let a failed slash command hold ready', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('/agent on', 'cmd-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['cmd-1']?.state).toBe('unknown'));
        f.submit('real turn', 'real-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const queued = f.native.queue[0]!;
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't1', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        const readyCalls = f.events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        expect(readyCalls).toHaveLength(1);
    });

    it('announces ready while a non-turn command is still in flight', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('first', 'first-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const first = f.native.queue[0]!;
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't1', item: {
            id: 'input', type: 'userMessage', clientId: first.clientUserMessageId, content: first.input
        } });
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        f.native.gate = method => method === 'thread/goal/get' ? gate : undefined;
        f.submit('/goal', 'goal-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['goal-1']?.state).toBe('unknown'));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledWith({ type: 'ready' });
        release();
        await f.drain();
        const readyCalls = f.events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        expect(readyCalls).toHaveLength(1);
    });

    it('announces ready on an interrupted turn although the paused queue holds input', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('A', 'a-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'interrupted' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
        expect((await f.ledger()).entries['b-1'].state).toBe('queued');
    });

    it('announces ready once for a duplicated completion', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('only', 'only-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const queued = f.native.queue[0]!;
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't1', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        const readyCalls = f.events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        expect(readyCalls).toHaveLength(1);
    });

    it('announces ready for a completion superseded by a newer started turn', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('only', 'only-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        const queued = f.native.queue[0]!;
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't1', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        await f.drain();
        const readyCalls = f.events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        expect(readyCalls).toHaveLength(1);
    });

    it('announces ready when a turn fails although queued input remains', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('A', 'a-1');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'failed' } });
        await f.drain();
        const readyCalls = f.events.mock.calls.filter(([event]) => (event as { type?: string })?.type === 'ready');
        expect(readyCalls).toHaveLength(1);
        expect((await f.ledger()).entries['b-1'].state).toBe('queued');
    });

    it('defers an earlier completion when a turn-start refresh history already includes queued input', async () => {
        const f = await fixture({ attached: true });
        await f.root.activate();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        const queued = f.native.queue[0]!;

        const readStarted = Promise.withResolvers<void>();
        const history = Promise.withResolvers<void>();
        f.native.gate = method => {
            if (method !== 'thread/read') return;
            readStarted.resolve();
            return history.promise;
        };
        try {
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't1', status: 'inProgress' } });
            await readStarted.promise;
            // The snapshot can see B running before the turn-start notification arrives.
            f.native.queue = [];
            f.native.thread.turns = [
                { id: 't1', status: 'completed', items: [] },
                { id: 't2', status: 'inProgress', items: [{ id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input }] }
            ];
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        } finally {
            history.resolve();
        }
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        f.native.thread.turns[1].status = 'completed';
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });

    it('defers ready when a cancellation preflight sees the drainer take queued input', async () => {
        const f = await fixture();
        await f.root.activate();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't1', status: 'inProgress' } });
        await f.drain();
        f.submit('B', 'b-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['b-1']?.state).toBe('queued'));
        const queued = f.native.queue[0]!;

        const listStarted = Promise.withResolvers<void>();
        const list = Promise.withResolvers<void>();
        f.native.gate = method => {
            if (method !== 'thread/queue/list') return;
            listStarted.resolve();
            return list.promise;
        };
        const cancel = f.cancel('b-1');
        try {
            await listStarted.promise;
            f.native.queue = [];
        } finally {
            list.resolve();
        }
        await expect(cancel).resolves.toBe('indeterminate');
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't1', status: 'completed' } });
        await f.drain();
        expect(f.events).not.toHaveBeenCalledWith({ type: 'ready' });

        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't2', status: 'inProgress' } });
        f.native.notify('item/completed', { threadId: 'thread', turnId: 't2', item: {
            id: 'input', type: 'userMessage', clientId: queued.clientUserMessageId, content: queued.input
        } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 't2', status: 'completed' } });
        await f.drain();
        expect(f.events).toHaveBeenCalledExactlyOnceWith({ type: 'ready' });
    });
});


it.each([['completed'], ['completed', 'failed'], ['failed', 'completed']])(
    'keeps queued child lifecycle ordered when history already contains terminal turns: %j', async (...statuses) => {
    const f = await fixture({ attached: true });
    const request = f.root.client.request.bind(f.root.client);
    const turns = statuses.map((status, index) => ({ id: `child-turn-${index}`, status,
        items: [{ id: `answer-${index}`, type: 'agentMessage', text: 'Already done.' }] }));
    vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
        if (method === 'thread/read' && (params as Record<string, unknown>)?.threadId === 'child') {
            return { thread: { id: 'child', parentThreadId: 'thread', turns } };
        }
        return request(method, params);
    });
    for (const turn of turns) {
        f.native.notify('turn/started', { threadId: 'child', turn: { id: turn.id, status: 'inProgress' } });
        f.native.notify('turn/completed', { threadId: 'child', turn });
    }
    await f.drain();
    const updates = f.send.mock.calls.map(([body]) => body).filter(body => body.type === 'agent-run-update');
    expect(updates.map(body => body.status)).toEqual(statuses.flatMap(status => ['running', status]));
    // A later turn in the same child can still legitimately run.
    f.native.notify('turn/started', { threadId: 'child', turn: { id: 'next-turn', status: 'inProgress' } });
    await f.drain();
    expect(f.send.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'agent-run-update', status: 'running' });
});

describe('shared Codex skills', () => {
    const plugin = { name: 'tools:review', description: 'Review code', enabled: true, scope: 'user',
        path: '/plugins/cache/tools/1.0/codex/skills/review/SKILL.md' };
    const local = { name: 'local-test-skill', description: 'Local' };
    const summary = { name: plugin.name, description: plugin.description };

    afterEach(() => { vi.restoreAllMocks(); });

    it('uses the activated directory for both skill sources on an early picker request', async () => {
        const f = await fixture();
        const cwd = join(f.metadata().path, 'activated');
        vi.spyOn(skills, 'listSkills').mockImplementation(async dir => dir === cwd ? [local] : [{ name: 'wrong-dir' }]);
        const list = vi.mocked(f.root.client.listSkills).mockResolvedValue({ data: [{ cwd, skills: [
            plugin, { ...plugin, path: '/duplicate/SKILL.md' }, { ...plugin, name: 'tools:disabled', enabled: false }
        ] }] });
        // The composer can request skills before the session-ready event.
        const response = f.rpc.get(RPC_METHODS.ListSkills)!({ flavor: 'codex' });
        f.root.acceptSettings({ model: 'mock', cwd });
        await f.root.activate();
        expect(await response).toEqual({ success: true, skills: [local, summary] });
        expect(list).toHaveBeenCalledWith(expect.objectContaining({ cwds: [cwd] }));
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('keeps local skills when native listing fails and respects disabled matches after recovery', async () => {
        const f = await fixture();
        const cwd = f.metadata().path;
        vi.spyOn(skills, 'listSkills').mockResolvedValue([local]);
        vi.mocked(f.root.client.listSkills).mockRejectedValueOnce(new Error('unavailable'))
            .mockResolvedValue({ data: [{ cwd, skills: [{ ...plugin, name: 'local-test-skill', enabled: false }] }] });
        await f.root.activate();
        const list = f.rpc.get(RPC_METHODS.ListSkills)!;
        expect(await list({})).toEqual({ success: true, skills: [local] });
        expect(await list({})).toEqual({ success: true, skills: [] });
    });

    it('returns local skills before the Hub deadline if Codex stalls', async () => {
        const f = await fixture({ attached: true });
        vi.spyOn(skills, 'listSkills').mockResolvedValue([local]);
        vi.mocked(f.root.client.listSkills).mockImplementation(() => new Promise(() => {}));
        await f.root.activate();
        vi.useFakeTimers();
        const result = f.rpc.get(RPC_METHODS.ListSkills)!({});
        await vi.advanceTimersByTimeAsync(7_999);
        expect(await Promise.race([result, Promise.resolve('pending')])).toEqual({ success: true, skills: [local] });
    });

    it('retains enabled and disabled names across failures until a successful empty inventory', async () => {
        const f = await fixture();
        const cwd = f.metadata().path;
        vi.spyOn(skills, 'listSkills').mockResolvedValue([local]);
        vi.mocked(f.root.client.listSkills)
            .mockResolvedValueOnce({ data: [{ cwd, skills: [plugin, { ...plugin, name: local.name, enabled: false }] }] })
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValueOnce({ data: [{ cwd, skills: [], errors: ['unavailable'] }] })
            .mockResolvedValueOnce({ data: [{ cwd, skills: [] }] })
            .mockRejectedValue(new Error('offline'));
        await f.root.activate();
        const list = f.rpc.get(RPC_METHODS.ListSkills)!;
        const expected = { success: true, skills: [summary] };
        expect(await list({})).toEqual(expected);
        expect(await list({})).toEqual(expected);
        expect(await list({})).toEqual(expected);
        expect(await list({})).toEqual({ success: true, skills: [local] });
        expect(await list({})).toEqual({ success: true, skills: [local] });
    });

    it('isolates local scan errors and never falls back to another working directory', async () => {
        const f = await fixture();
        const cwd = f.metadata().path;
        vi.spyOn(skills, 'listSkills').mockRejectedValue(new Error('invalid manifest'));
        vi.mocked(f.root.client.listSkills).mockResolvedValueOnce({ data: [{ cwd, skills: [plugin] }] })
            .mockRejectedValue(new Error('offline'));
        await f.root.activate();
        const list = f.rpc.get(RPC_METHODS.ListSkills)!;
        expect(await list({})).toEqual({ success: true, skills: [summary] });
        f.root.acceptSettings({ model: 'mock', cwd: join(cwd, 'other') });
        expect(await list({})).toEqual({ success: false, error: expect.any(String) });
    });

    it('does not start a native request after the picker timed out waiting for activation', async () => {
        const f = await fixture();
        vi.spyOn(skills, 'listSkills').mockResolvedValue([local]);
        vi.useFakeTimers();
        const result = f.rpc.get(RPC_METHODS.ListSkills)!({});
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await result).toEqual({ success: true, skills: [local] });
        await f.root.activate();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.root.client.listSkills).not.toHaveBeenCalled();
    });

    it('uses late native results without letting an older response overwrite a newer one', async () => {
        const f = await fixture();
        const cwd = f.metadata().path;
        vi.spyOn(skills, 'listSkills').mockResolvedValue([]);
        type Response = Awaited<ReturnType<CodexAppServerClient['listSkills']>>;
        let finish!: (result: Response) => void;
        const slow = () => new Promise<Response>(resolve => { finish = resolve; });
        vi.mocked(f.root.client.listSkills).mockImplementationOnce(slow)
            .mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(slow)
            .mockResolvedValueOnce({ data: [{ cwd, skills: [] }] }).mockRejectedValue(new Error('offline'));
        await f.root.activate();
        vi.useFakeTimers();
        const list = f.rpc.get(RPC_METHODS.ListSkills)!;
        const first = list({});
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await first).toEqual({ success: true, skills: [] });
        finish({ data: [{ cwd, skills: [plugin] }] });
        await vi.advanceTimersByTimeAsync(0);
        expect(await list({})).toEqual({ success: true, skills: [summary] });
        const second = list({});
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await second).toEqual({ success: true, skills: [summary] });
        expect(await list({})).toEqual({ success: true, skills: [] });
        finish({ data: [{ cwd, skills: [plugin] }] });
        await vi.advanceTimersByTimeAsync(0);
        expect(await list({})).toEqual({ success: true, skills: [] });
    });
});

describe('shared root startup collaboration mode', () => {
    it.each(['default', 'plan'] as const)('keeps the reported %s mode without sending another update', async mode => {
        const f = await fixture({ resumeSettings: { collaborationMode: { mode } } });
        const request = vi.spyOn(f.root.client, 'request');
        await f.root.activate({ collaborationMode: mode });
        expect(request.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
        expect(f.sessionReady).toHaveBeenCalledOnce();
    });

    it.each(['plan', null])('requests Default when the resume response reports %s', async mode => {
        const f = await fixture({ resumeSettings: { collaborationMode: mode ? { mode } : null } });
        const request = vi.spyOn(f.root.client, 'request');
        await f.root.activate({ collaborationMode: 'default' });
        expect(request).toHaveBeenCalledWith('thread/settings/update', expect.objectContaining({
            collaborationMode: expect.objectContaining({ mode: 'default' })
        }));
        expect(f.sessionReady).toHaveBeenCalledOnce();
    });
});

describe('externally attached root', () => {
    it('skips MCP, instructions and initial settings injection, and disables lifecycle actions', async () => {
        const builds = vi.mocked(buildHapiMcpBridge).mock.calls.length;
        const calls = vi.spyOn(CodexAppServerClient.prototype, 'request');
        const beforeSubscribe = vi.fn(async () => {});
        const end = vi.fn(async () => {});
        try {
            const f = await fixture({ attached: true, end, beforeSubscribe });
            await f.root.activate({ permissionMode: 'yolo', model: 'must-not-inject' });
            expect(vi.mocked(buildHapiMcpBridge).mock.calls).toHaveLength(builds);
            expect(beforeSubscribe).toHaveBeenCalledWith('thread');
            expect(calls).toHaveBeenCalledWith('thread/resume', { threadId: 'thread' });
            expect(calls.mock.calls.some(([method]) => ['thread/start', 'thread/settings/update', 'thread/metadata/update'].includes(method))).toBe(false);
            expect(() => f.root.config({})).toThrow('cannot inject');
            expect(f.metadata().capabilities).toMatchObject({ terminal: false, conversationHistory: {
                forkCurrent: false, forkAtMessage: false, forkLatestCompleted: false, rewindToMessage: false } });
            await expect(f.rpc.get(RPC_METHODS.ClearConversation)!({})).rejects.toThrow('owning desktop');
            await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({})).rejects.toThrow('owning desktop');
            await f.root.close(false);
            expect(calls.mock.calls.some(([method]) => ['thread/archive', 'thread/queue/delete', 'turn/interrupt'].includes(method))).toBe(false);
        } finally { calls.mockRestore(); }
    });
    it.each(['thread/reverted', 'thread/rolledBack'])('freezes immediately on native %s', async method => {
        const end = vi.fn(async () => {}); const f = await fixture({ attached: true, end });
        await f.root.activate();
        f.native.notify(method, { threadId: 'thread' });
        expect(f.metadata().conversationHistoryDiverged).toBe(true);
        expect(f.metadata().codexRuntime?.state).toBe('history-changed');
        expect(end).toHaveBeenCalledWith(f.root, false, 'history-changed');
        await expect(f.rpc.get(RPC_METHODS.SetSessionConfig)!({ model: 'changed' })).rejects.toThrow('stopping');
    });
    it.each(['thread/deleted', 'thread/closed'])('detaches on native %s without archiving the engine', async method => {
        const end = vi.fn(async () => {}); const f = await fixture({ attached: true, end });
        await f.root.activate(); f.native.notify(method, { threadId: 'thread' }); await f.drain();
        expect(end).toHaveBeenCalledWith(f.root, false, 'unavailable');
    });
    it('fails closed on unverifiable native history and never reconnects a lost engine', async () => {
        const end = vi.fn(async () => {}); const f = await fixture({ attached: true, end });
        await f.root.activate();
        const request = vi.spyOn(f.root.client, 'request').mockRejectedValue(new Error('read unavailable'));
        await expect(f.root.refresh()).rejects.toThrow('read unavailable');
        expect(end).toHaveBeenCalledWith(f.root, false, 'unavailable');
        request.mockRestore();
        const other = await fixture({ attached: true, end }); await other.root.activate();
        other.native.initialized = false; other.native.abandoned();
        expect(end).toHaveBeenCalledWith(other.root, false, 'unavailable');
        expect(other.native.initialized).toBe(false);
    });
    it('revalidates history before an explicit native control instead of relying only on rewrite notifications', async () => {
        let changed = false;
        const validateHistory = vi.fn(async () => { if (changed) throw new Error('changed history'); });
        const end = vi.fn(async () => {}); const f = await fixture({ attached: true, end, validateHistory });
        await f.root.activate(); changed = true;
        const request = vi.spyOn(f.root.client, 'request');
        await expect(f.rpc.get(RPC_METHODS.SetSessionConfig)!({ model: 'must-not-apply' })).rejects.toThrow('changed history');
        expect(request.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
        expect(end).toHaveBeenCalledWith(f.root, false, 'unavailable');
    });
});

describe('native readiness after Hub reconnect', () => {
    it('replays readiness only after an activated root revalidates native history', async () => {
        const f = await fixture()
        f.reconnect()
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(false))
        expect(f.sessionReady).not.toHaveBeenCalled()
        await f.root.activate()
        expect(f.sessionReady).toHaveBeenCalledTimes(1)
        f.reconnect()
        await vi.waitFor(() => expect(f.sessionReady).toHaveBeenCalledTimes(2))
    })

    it('does not replay readiness if native revalidation fails', async () => {
        const f = await fixture()
        await f.root.activate()
        const read = vi.spyOn(f.root.client, 'request').mockRejectedValue(new Error('native unavailable'))
        f.reconnect()
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith('thread/read', expect.anything()))
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(f.sessionReady).toHaveBeenCalledTimes(1)
    })
})

describe('async question delivery', () => {
    const item = { type: 'agentMessage', id: 'async_call', delivery: 'async', text: 'Which client?',
        questions: [{ title: 'Which client?', options: ['Web', 'Terminal'] }] };

    it.each([false, true])('routes question answers through native user input (active: %s)', async active => {
        const f = await fixture(); await f.root.activate();
        if (active) f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn', status: 'inProgress' } });
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await f.drain();
        const q = asyncQuestionsForItem('thread', item)[0];
        expect(f.state().requests![q.id].tool).toBe('request_user_input');
        const method = active ? 'turn/steer' : 'turn/start';
        const original = f.root.client.request.bind(f.root.client);
        const request = vi.spyOn(f.root.client, 'request').mockImplementation(async (name, params) => {
            if (name !== method) return original(name, params);
            const p = params as Record<string, unknown>;
            f.native.notify('item/completed', { threadId: 'thread', turnId: 'answer-turn', item: {
                type: 'userMessage', id: 'native-answer', clientId: p.clientUserMessageId, content: p.input
            } });
            return {};
        });
        try {
            await f.rpc.get(RPC_METHODS.Permission)!({ id: q.id, approved: true, answers: { [q.questionItemId]: ['Web'] } });
            await f.drain();
            expect(request).toHaveBeenCalledWith(method, expect.objectContaining({ threadId: 'thread',
                ...(active ? { expectedTurnId: 'turn' } : {}), input: [expect.objectContaining({ text: expect.stringContaining(q.questionItemId.replaceAll('"', '\\"')) })] }));
            expect(f.native.responses).toEqual([]);
            expect(f.state().requests![q.id]).toBeUndefined();
            expect(f.state().completedRequests![q.id]).toMatchObject({ status: 'resolved' });
        } finally { request.mockRestore(); }
    });

    it('preserves an explicit dismissal when a new root replays the same native thread', async () => {
        const before = await fixture(); await before.root.activate();
        before.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await before.drain();
        const q = asyncQuestionsForItem('thread', item)[0];
        await before.rpc.get(RPC_METHODS.Permission)!({ id: q.id, approved: false });
        await before.root.close(false);

        const after = await fixture({ initialState: before.state() });
        after.native.thread.turns = [{ id: 'turn', status: 'completed', items: [item] }];
        await after.root.refresh();
        expect(after.state().requests?.[q.id]).toBeUndefined();
        expect(after.state().completedRequests?.[q.id]).toMatchObject({ status: 'canceled', decision: 'denied' });
    });

    it('retains unanswered questions across turn completion and native reconnect', async () => {
        const f = await fixture(); await f.root.activate();
        f.native.thread.turns = [{ id: 'turn', status: 'completed', items: [item] }];
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        f.native.notify('turn/completed', { threadId: 'thread', turn: f.native.thread.turns[0] });
        await f.drain();
        const q = asyncQuestionsForItem('thread', item)[0];
        expect(f.state().requests![q.id]).toBeDefined();
        f.native.initialized = false; f.native.abandoned();
        await vi.waitFor(() => expect(f.native.initialized).toBe(true));
        await f.root.refresh();
        expect(f.state().requests![q.id]).toBeDefined();
        expect(f.state().completedRequests?.[q.id]).toBeUndefined();
    });
});

async function startCompaction(f: Awaited<ReturnType<typeof fixture>>, id = 'input', turnId = 'compacting-turn') {
    f.native.queue = [{ id: `native-${id}`, clientUserMessageId: id, input: [{ type: 'text', text: id }] }];
    await f.root.refresh();
    f.native.queue = [];
    // Native removes input before announcing the turn and before recording userMessage.
    f.native.notify('thread/queue/changed', { threadId: 'thread' });
    await vi.waitFor(() => expect(f.uncertain).toHaveBeenCalledWith(expect.arrayContaining([id])));
    const turn = { id: turnId, status: 'inProgress', items: [] };
    f.native.thread.turns.push(turn);
    f.native.notify('turn/started', { threadId: 'thread', turn });
    f.native.notify('item/started', { threadId: 'thread', turnId, item: { id: 'compact', type: 'contextCompaction' } });
    return turn;
}

describe('history stored by the pre-shared launcher (#2086)', () => {
    const turn = (id: string, text = id): NativeTurn => ({ id, status: 'completed', items: [{ id: `${id}-answer`, type: 'agentMessage', text }] });
    const replayed = (f: Awaited<ReturnType<typeof fixture>>) => f.send.mock.calls.map(([body]) => body.message ?? body);

    it('captures the stored turns once and replays only later ones, also after a restart', async () => {
        const f = await fixture({ metadata: { codexLegacyTurns: {} }, turns: [turn('old-1', 'same text'), turn('old-2')] });
        expect(f.send).not.toHaveBeenCalled();
        expect(f.metadata().codexLegacyTurns).toEqual({ thread: ['old-1', 'old-2'] });

        f.native.thread.turns.push(turn('new', 'same text'));
        await f.root.refresh();
        expect(replayed(f)).toEqual(['same text']);
        expect(f.send.mock.calls[0][1]).toBe('codex:thread:new:new-answer:agent_message');

        const restarted = await fixture({ metadata: { codexLegacyTurns: f.metadata().codexLegacyTurns }, turns: f.native.thread.turns });
        expect(replayed(restarted)).toEqual(['same text']);
        expect(restarted.metadata().codexLegacyTurns).toEqual({ thread: ['old-1', 'old-2'] });
    });

    it('keeps the full stable-id replay for sessions the shared launcher created', async () => {
        const f = await fixture({ turns: [turn('old')] });
        expect(replayed(f)).toEqual(['old']);
        expect(f.metadata().codexLegacyTurns).toBeUndefined();
    });

    it('captures child threads per turn, retries a flaky read, and keeps replaying an unreadable one', async () => {
        const children: Record<string, NativeTurn[]> = { child: [turn('child-old')], flaky: [turn('flaky-old')], broken: [turn('broken-old')] };
        let readable = false; let flakyFailures = 1;
        const request = vi.spyOn(CodexAppServerClient.prototype, 'request').mockImplementation(async function (this: CodexAppServerClient, method, params) {
            const id = String((params as Record<string, unknown> | undefined)?.threadId);
            if (method === 'thread/list') return { data: Object.keys(children).map(id => ({ id, parentThreadId: 'thread' })) };
            if (method === 'thread/loaded/list') return { data: [] };
            if (method === 'thread/read' && id in children) {
                if (id === 'broken' && !readable) throw new Error('unreadable');
                if (id === 'flaky' && flakyFailures-- > 0) throw new Error('transient');
                return { thread: { id, parentThreadId: 'thread', turns: children[id] } };
            }
            return { model: 'mock', thread: { id: 'thread', turns: [] }, data: [] };
        });
        try {
            const f = await fixture({ metadata: { codexLegacyTurns: {} } });
            expect(f.send).not.toHaveBeenCalled();
            expect(f.metadata().codexLegacyTurns).toEqual({ thread: [], child: ['child-old'], flaky: ['flaky-old'], broken: [] });

            // A reply the Hub missed while disconnected must still be recoverable.
            readable = true;
            for (const id of Object.keys(children)) children[id].push(turn(`${id}-new`));
            await (f.root as unknown as { refreshChildren(subscribe: boolean): Promise<void> }).refreshChildren(false);
            expect(replayed(f).filter(body => body.type === 'message').map(body => body.message).sort())
                .toEqual(['broken-new', 'broken-old', 'child-new', 'flaky-new']);
        } finally { request.mockRestore(); }
    });

    it('fails the bind when the capture cannot be persisted', async () => {
        await expect(fixture({ metadata: { codexLegacyTurns: {} }, metadataFlushed: false })).rejects.toThrow('legacy Codex history boundary');
    });
});

describe('optional bounded history replay', () => {
    it.each([
        { configured: ' other, thread ', fullHistory: false, bounded: true },
        { configured: ' * ', fullHistory: false, bounded: true },
        { configured: '*', fullHistory: true, bounded: false },
        { configured: 'other', fullHistory: false, bounded: false },
        { configured: '', fullHistory: false, bounded: false },
    ])('reads the expected history window: %j', async ({ configured, fullHistory, bounded }) => {
        const f = await fixture();
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', configured);
        const request = vi.spyOn(f.root.client, 'request');
        request.mockResolvedValueOnce({ thread: { id: 'thread', historyMode: 'paginated' } });
        if (bounded) request.mockResolvedValueOnce({ data: [{ id: 'new', items: [] }], nextCursor: 'older' });
        else request.mockResolvedValueOnce({ data: [{ id: 'old', items: [] }], nextCursor: 'next' })
            .mockResolvedValueOnce({ data: [{ id: 'new', items: [] }] });
        try {
            expect((await f.root.readThread('thread', fullHistory)).turns).toEqual(
                bounded ? [{ id: 'new', items: [] }] : [{ id: 'old', items: [] }, { id: 'new', items: [] }]);
            const calls = request.mock.calls.filter(([method]) => method === 'thread/turns/list');
            expect(calls).toHaveLength(bounded ? 1 : 2);
            expect(calls[0]?.[1]).toMatchObject(bounded
                ? { sortDirection: 'desc', limit: 1, itemsView: 'full' }
                : { sortDirection: 'asc', itemsView: 'full' });
        } finally { request.mockRestore(); vi.unstubAllEnvs(); }
    });

    it('retains legacy history reads when the native thread does not support pagination', async () => {
        const f = await fixture();
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', '*');
        const request = vi.spyOn(f.root.client, 'request');
        request.mockResolvedValueOnce({ thread: { id: 'thread' } })
            .mockResolvedValueOnce({ thread: { id: 'thread', turns: [{ id: 'old', items: [] }] } });
        try {
            expect((await f.root.readThread()).turns).toEqual([{ id: 'old', items: [] }]);
            expect(request).toHaveBeenLastCalledWith('thread/read', { threadId: 'thread', includeTurns: true });
        } finally { request.mockRestore(); vi.unstubAllEnvs(); }
    });

    it.each([true, false])('preserves initial subscription and child discovery; selected root: %s', async selected => {
        const f = await fixture();
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', selected ? 'thread' : 'other');
        const request = vi.spyOn(f.root.client, 'request');
        try {
            await f.root.bind('thread', {}, true);
            expect(request).toHaveBeenCalledWith('thread/resume', { threadId: 'thread' });
            expect(request.mock.calls.some(([method]) => method === 'thread/list')).toBe(true);
        } finally { request.mockRestore(); vi.unstubAllEnvs(); }
    });

    it('restores loaded child subscriptions, pending questions and live events after a lazy-root reconnect', async () => {
        const f = await fixture();
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        const question: NativeRequest = { id: 'native-question', method: 'item/tool/requestUserInput', params: {
            threadId: 'child', turnId: 'child-turn', itemId: 'question',
            questions: [{ id: 'choice', header: 'Choose', question: 'Which?', options: [{ label: 'A', description: 'A' }] }]
        } };
        const original = f.root.client.request.bind(f.root.client);
        const request = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const p = params as Record<string, unknown> | undefined;
            if (method === 'thread/list') return { data: [{ id: 'child', parentThreadId: 'thread' }, { id: 'unloaded', parentThreadId: 'thread' }] };
            if (method === 'thread/loaded/list') return { data: ['child', 'unrelated'] };
            if (method === 'thread/read' && p?.threadId === 'child') return { thread: { id: 'child', parentThreadId: 'thread' } };
            if (method === 'thread/resume' && p?.threadId === 'child') {
                f.native.serverRequest(question);
                f.native.notify('item/completed', { threadId: 'child', turnId: 'child-turn',
                    item: { id: 'answer', type: 'agentMessage', text: 'Child still connected' } });
                return { thread: { id: 'child' } };
            }
            return original(method, params);
        });
        try {
            await f.root.activate();
            f.native.serverRequest(question);
            await vi.waitFor(() => expect(Object.keys(f.state().requests ?? {})).toHaveLength(1));
            const oldKey = Object.keys(f.state().requests!)[0];
            f.native.initialized = false; f.native.abandoned();
            await vi.waitFor(() => expect(request).toHaveBeenCalledWith('thread/resume', { threadId: 'child', excludeTurns: true }));
            await vi.waitFor(() => {
                expect(f.state().completedRequests?.[oldKey]?.status).toBe('canceled');
                expect(Object.keys(f.state().requests ?? {})).toHaveLength(1);
                expect(Object.keys(f.state().requests!)[0]).not.toBe(oldKey);
            });
            const newKey = Object.keys(f.state().requests!)[0];
            await f.rpc.get(RPC_METHODS.Permission)!({ id: newKey, approved: true, answers: { choice: ['A'] } });
            await vi.waitFor(() => expect(f.native.responses).toContainEqual({
                id: 'native-question', result: { answers: { choice: { answers: ['A'] } } }
            }));
            await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
                type: 'agent-run-trace', agentId: 'child', message: expect.objectContaining({ type: 'message', message: 'Child still connected' })
            }), expect.any(String)));
            expect(request.mock.calls.some(([method, params]) => method === 'thread/resume'
                && ['unloaded', 'unrelated'].includes(String((params as Record<string, unknown>)?.threadId)))).toBe(false);
            expect(request.mock.calls.some(([method, params]) => method === 'thread/read'
                && (params as Record<string, unknown>)?.includeTurns === true
                && (params as Record<string, unknown>)?.threadId === 'child')).toBe(false);
            expect(request.mock.calls.some(([method, params]) => method === 'thread/turns/list'
                && (params as Record<string, unknown>)?.threadId === 'child')).toBe(false);
        } finally { request.mockRestore(); vi.unstubAllEnvs(); }
    });
});
describe('historical fork during generation', () => {
    it('rejects steered and unknown-status boundaries before creating a child', async () => {
        const create = vi.fn<RootHost['create']>()
        const f = await fixture({ create })
        f.native.thread.turns = [
            { id: 'earlier', status: 'completed', items: [
                { id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] },
                { id: 'u2', type: 'userMessage', clientId: 'steer' }
            ] },
            { id: 'unknown', status: 'unknown', items: [{ id: 'u3', type: 'userMessage', clientId: 'unknown' }] },
            { id: 'running', status: 'inProgress', items: [] }
        ]
        await f.root.refresh()
        await f.root.activate()
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ messageLocalId: 'steer' })).rejects.toThrow('first message')
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ messageLocalId: 'unknown' })).rejects.toThrow('completed')
        expect(create).not.toHaveBeenCalled()
    })
    it('creates a child before a completed turn without interrupting the active source', async () => {
        const initialSettings = vi.fn(async () => {})
        const create = vi.fn<RootHost['create']>(async () => ({ threadId: 'child',
            session: { sessionId: 'child-session' }, initialSettings }) as unknown as SharedCodexRoot)
        const f = await fixture({ create })
        f.native.thread.turns = [
            { id: 'earlier', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'local-earlier' }] },
            { id: 'running', status: 'inProgress', items: [{ id: 'u2', type: 'userMessage', clientId: 'local-running' }] }
        ]
        await f.root.refresh()
        await f.root.activate()
        const request = vi.spyOn(f.root.client, 'request')
        const fork = f.rpc.get(RPC_METHODS.ForkConversation)!
        await expect(fork({ messageLocalId: 'local-earlier' })).resolves.toEqual({ nativeSessionId: 'child', sessionId: 'child-session' })
        expect(create).toHaveBeenCalledWith('thread/fork', expect.objectContaining({ threadId: 'thread', beforeTurnId: 'earlier' }), f.root)
        expect(f.state().steeringActive).toBe(true)
        expect(request.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false)
        await expect(fork({})).rejects.toThrow('busy')
        await expect(fork({ messageLocalId: 'local-running' })).rejects.toThrow('completed')
        expect(create).toHaveBeenCalledTimes(1)
    })
})

describe('compaction delivery confirmation', () => {
    async function compactBatch() {
        const f = await fixture();
        await f.root.activate();
        f.submit('BATCH-A', 'original-A');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.submit('BATCH-B', 'original-B');
        await vi.waitFor(() => expect(f.native.queue[0]?.input).toEqual([
            { type: 'text', text: 'BATCH-A' }, { type: 'text', text: 'BATCH-B' }
        ]));
        const submission = structuredClone(f.native.queue[0]);
        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        await f.drain();
        expect(f.uncertain).not.toHaveBeenCalled();
        f.native.queue = [];
        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        const turn = { id: 'batch-turn', status: 'inProgress', items: [] };
        f.native.thread.turns.push(turn);
        f.native.notify('turn/started', { threadId: 'thread', turn });
        f.native.notify('item/started', { threadId: 'thread', turnId: turn.id,
            item: { id: 'batch-compact', type: 'contextCompaction' } });
        await f.drain();
        expect(f.state().codexCompactionPendingMessageIds).toEqual(['original-A', 'original-B']);
        expect(f.consumed).not.toHaveBeenCalled();
        return { f, submission, turn };
    }

    it('tracks every original batch member during compaction until native acceptance', async () => {
        const { f, submission, turn } = await compactBatch();
        f.native.notify('item/started', { threadId: 'thread', turnId: turn.id,
            item: { id: 'batch-user', type: 'userMessage', clientId: submission.clientUserMessageId, content: submission.input } });
        await f.drain();
        expect(f.consumed).toHaveBeenCalledExactlyOnceWith(['original-A', 'original-B'], { steered: undefined });
        expect(f.state().codexCompactionPendingMessageIds).toEqual([]);
        expect(f.native.queue).toEqual([]);
    });

    it.each(['completed', 'interrupted', 'failed'])('keeps an unaccepted batch uncertain after a %s compaction turn', async status => {
        const { f, turn } = await compactBatch();
        turn.status = status;
        f.native.notify('turn/completed', { threadId: 'thread', turn });
        await f.drain();
        expect(f.state().codexCompactionPendingMessageIds).toEqual([]);
        expect(f.consumed).not.toHaveBeenCalled();
        const ledger = await f.ledger();
        expect(ledger.entries['original-A'].state).toBe('unknown');
        expect(ledger.entries['original-B'].state).toBe('unknown');
        expect(f.native.queue).toEqual([]);
    });

    it('does not turn uncertainty discovered by a cold snapshot into live compaction evidence', async () => {
        const f = await fixture();
        f.native.queue = [{ id: 'old-native', clientUserMessageId: 'old', input: [] }];
        await f.root.refresh();
        f.native.queue = [];
        await f.root.refresh();
        expect(f.uncertain).toHaveBeenCalledWith(['old']);
        f.native.thread.turns.push({ id: 'later', status: 'inProgress', items: [] });
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'later' } });
        f.native.notify('item/started', { threadId: 'thread', turnId: 'later', item: { id: 'c', type: 'contextCompaction' } });
        await f.drain();
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] });
    });

    it('reports only freshly dequeued input as waiting, without acknowledging or replaying it', async () => {
        const f = await fixture();
        const request = vi.spyOn(f.root.client, 'request');
        const turn = await startCompaction(f);
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['input'] }));
        expect(f.consumed).not.toHaveBeenCalled();
        expect(request.mock.calls.some(([method]) => method === 'thread/queue/add')).toBe(false);
        f.native.notify('item/started', { threadId: 'thread', turnId: turn.id,
            item: { id: 'user', type: 'userMessage', clientId: 'input', content: [] } });
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['input'], { steered: undefined }));
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] });
    });

    it.each(['completed', 'interrupted', 'failed'])('restores uncertainty when the turn is %s without consumption', async status => {
        const f = await fixture();
        const turn = await startCompaction(f);
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['input'] }));
        turn.status = status;
        f.native.notify('turn/completed', { threadId: 'thread', turn });
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] }));
        expect(f.consumed).not.toHaveBeenCalled();
        await startCompaction(f, 'next', 'next-turn');
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['next'] }));
    });

    it('withdraws waiting at compaction completion and ignores child and stale turn events', async () => {
        const f = await fixture();
        const turn = await startCompaction(f);
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['input'] }));
        for (const [threadId, turnId] of [['child', turn.id], ['thread', 'stale']]) {
            f.native.notify('item/completed', { threadId, turnId, item: { id: 'other', type: 'contextCompaction' } });
        }
        await f.drain();
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['input'] });
        f.native.notify('item/completed', { threadId: 'thread', turnId: turn.id, item: { id: 'compact', type: 'contextCompaction' } });
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] }));
        expect(f.consumed).not.toHaveBeenCalled();
    });

    it('does not keep waiting after native disconnect or stopping', async () => {
        const f = await fixture();
        await startCompaction(f);
        await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['input'] }));
        f.native.initialized = false;
        f.native.abandoned();
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] });
        await vi.waitFor(() => expect(f.native.initialized).toBe(true));
        await f.root.refresh();
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] });
        f.root.stopAccepting();
        expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: [] });
    });

    it('still reports a fresh dequeue as waiting when a lazy reconnect missed the earlier active turn', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('A', 'a-1');
        await vi.waitFor(async () => expect((await f.ledger()).entries['a-1']?.state).toBe('queued'));
        f.native.queue.pop();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 't1', status: 'inProgress' } });
        await f.drain();

        // t1 completes offline and t2 runs after it; a lazy snapshot reads only t2.
        const t2 = { id: 't2', status: 'completed', items: [] };
        f.native.thread.turns = [{ id: 't1', status: 'completed', items: [] }, t2];
        vi.stubEnv('HAPI_CODEX_LAZY_HISTORY_IDS', 'thread');
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/read') return { thread: { id: 'thread', historyMode: 'paginated' } } as never;
            if (method === 'thread/turns/list') {
                const page = params as { sortDirection?: string; limit?: number };
                if (page.sortDirection === 'desc' && page.limit === 1) return { data: [structuredClone(t2)], nextCursor: 'older' } as never;
                return { data: structuredClone(f.native.thread.turns) } as never;
            }
            return request(method, params) as never;
        });
        try {
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();

            await startCompaction(f, 'c', 't3');
            await vi.waitFor(() => expect(f.state()).toMatchObject({ codexCompactionPendingMessageIds: ['c'] }));
        } finally { spy.mockRestore(); vi.unstubAllEnvs(); }
    });
});

describe('/compact while Codex is busy', () => {
    /** An active turn, plus a spy on every native request the command makes. */
    async function busyFixture() {
        const f = await fixture();
        await f.root.activate();
        const request = vi.spyOn(f.root.client, 'request');
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn', status: 'inProgress' } });
        return { f, request };
    }
    const refusedNotices = (f: Awaited<ReturnType<typeof fixture>>) =>
        f.events.mock.calls.map(([event]) => event).filter(event => String(event.message ?? '').includes('/compact was not run'));

    it('compacts at once when the thread is idle with an empty queue', async () => {
        const f = await fixture();
        await f.root.activate();
        const request = vi.spyOn(f.root.client, 'request');
        f.submit('/compact', 'compact-idle');
        await vi.waitFor(() => expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(true));
        expect(f.consumed).toHaveBeenCalledWith(['compact-idle'], { steered: undefined });
        expect(refusedNotices(f)).toEqual([]);
    });

    it('does not compact while a turn is running or submissions are queued', async () => {
        const { f, request } = await busyFixture();
        f.submit('/compact', 'compact-turn');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-turn'], { steered: undefined }));
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
        expect(refusedNotices(f)).toHaveLength(1);
        // A queued submission blocks the command too, once the turn is gone.
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
        f.submit('A', 'queued-a');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.submit('/compact', 'compact-queued');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-queued'], { steered: undefined }));
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
        expect(refusedNotices(f)).toHaveLength(2);
    });

    it('compacts after an interrupt even though Codex still holds queued input', async () => {
        const { f, request } = await busyFixture();
        f.submit('A', 'held-a');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'interrupted' } });
        f.submit('/compact', 'compact-interrupted');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-interrupted'], { steered: undefined }));
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(true);
        expect(f.native.queue).toHaveLength(1);
        expect(refusedNotices(f)).toEqual([]);
    });

    it('refuses when a turn starts while the queue is read', async () => {
        const f = await fixture();
        await f.root.activate();
        const original = f.root.client.request.bind(f.root.client);
        const request = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list') {
                // The native drainer starts a turn while the queue is read.
                f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'late', status: 'inProgress' } });
            }
            return await original(method, params as Record<string, unknown>);
        });
        f.submit('/compact', 'compact-race');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-race'], { steered: undefined }));
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
        expect(refusedNotices(f)).toHaveLength(1);
    });

    it('lets a message sent after a refused compaction queue normally', async () => {
        const { f, request } = await busyFixture();
        f.submit('/compact', 'compact-busy');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-busy'], { steered: undefined }));
        f.submit('C', 'later-c');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        // The later message stays an ordinary native queued submission.
        expect(f.consumed).not.toHaveBeenCalledWith(['later-c'], { steered: undefined });
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
    });

    it('does not replay a refused compaction redelivered after the turn ends', async () => {
        const { f, request } = await busyFixture();
        f.submit('/compact', 'compact-redelivered');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-redelivered'], { steered: undefined }));
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'failed' } });
        const acked = f.consumed.mock.calls.length;
        // Hub redelivery of the same local id after the turn failed.
        f.submit('/compact', 'compact-redelivered');
        await vi.waitFor(() => expect(f.consumed.mock.calls.length).toBeGreaterThan(acked));
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
    });

    it('refuses two compaction commands independently without compacting', async () => {
        const { f, request } = await busyFixture();
        f.submit('/compact', 'compact-1');
        f.submit('/compact', 'compact-2');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['compact-2'], { steered: undefined }));
        expect(f.consumed).toHaveBeenCalledWith(['compact-1'], { steered: undefined });
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
        expect(refusedNotices(f)).toHaveLength(2);
    });

    it('leaves other slash commands unchanged while a turn is running', async () => {
        const { f, request } = await busyFixture();
        f.submit('/exit', 'exit-id');
        await vi.waitFor(() => expect(f.consumed).toHaveBeenCalledWith(['exit-id'], { steered: undefined }));
        expect(f.events).toHaveBeenCalledWith({ type: 'message', message: expect.stringContaining('End session') });
        expect(request.mock.calls.some(([method]) => method === 'thread/compact/start')).toBe(false);
    });
});

async function completePlan(f: Awaited<ReturnType<typeof fixture>>, status = 'completed') {
    await f.root.applySettings({ collaborationMode: 'plan' });
    const turn = { id: 'plan-turn', status: 'inProgress', items: [{ id: 'plan-item', type: 'plan', text: '# Implement me' }] };
    f.native.thread.turns.push(turn);
    f.native.notify('turn/started', { threadId: 'thread', turn: { id: turn.id } });
    f.native.notify('item/completed', { threadId: 'thread', turnId: turn.id, item: turn.items[0] });
    expect(f.state().codexPlanProposalId).toBeNull();
    turn.status = status;
    f.native.notify('turn/completed', { threadId: 'thread', turn: { id: turn.id, status } });
    await vi.waitFor(() => expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ name: 'ExitPlanMode' }), expect.any(String)));
    return codexPlanProposalId('thread', turn.id, 'plan-item');
}

it('keeps the active round measurable when only the hub reconnects', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1_000_000);
            const f = await fixture();
            await f.root.activate();
            const settled = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await f.drain(); };
            f.native.notify('thread/tokenUsage/updated', { threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } } });
            vi.setSystemTime(1_001_000);
            await f.drain();
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
            vi.setSystemTime(1_002_000);
            await f.drain();
            // Hub-only reconnect: the native turn keeps running without a new
            // turn/started, so the active round's ledger identity, baseline
            // and windows must survive the replay.
            f.reconnect();
            await settled();
            f.native.notify('thread/tokenUsage/updated', { threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } } });
            vi.setSystemTime(1_003_000);
            await f.drain();
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
            vi.setSystemTime(1_004_000);
            await f.drain();
            expect(f.send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
                expect.objectContaining({ durationMs: 2_000, generationMs: 2_000, generationOutputTokens: 60 })
            ]);
        } finally { vi.useRealTimers(); }
    });

    it('keeps timing approval waits out of generation after a reconnect', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(1_000_000);
            const f = await fixture();
            await f.root.activate();
            const settled = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await f.drain(); };
            f.native.notify('thread/tokenUsage/updated', { threadId: 'thread', tokenUsage: { total: { output_tokens: 100 } } });
            vi.setSystemTime(1_001_000);
            await f.drain();
            // App-server reconnect: the re-armed permissions must keep the
            // host's user-wait hook, or approval waits count as generation.
            await (f.root as unknown as { reconnect(): Promise<void> }).reconnect();
            f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
            vi.setSystemTime(1_002_000);
            await f.drain();
            const question: NativeRequest = { id: 'native-question', method: 'item/tool/requestUserInput', params: {
                threadId: 'thread', turnId: 'turn', itemId: 'question',
                questions: [{ id: 'choice', header: 'Choose', question: 'Which?', options: [{ label: 'A', description: 'A' }] }]
            } };
            vi.setSystemTime(1_003_000);
            f.native.serverRequest(question);
            for (let i = 0; i < 200 && Object.keys(f.state().requests ?? {}).length === 0; i++) await Promise.resolve();
            await f.drain();
            const key = Object.keys(f.state().requests!)[0];
            expect(key, 'approval surfaced after reconnect').toBeTruthy();
            vi.setSystemTime(1_003_500);
            await f.rpc.get(RPC_METHODS.Permission)!({ id: key, approved: true, answers: { choice: ['A'] } });
            await settled();
            f.native.notify('thread/tokenUsage/updated', { threadId: 'thread', tokenUsage: { total: { output_tokens: 160 } } });
            vi.setSystemTime(1_004_000);
            await f.drain();
            f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
            vi.setSystemTime(1_005_000);
            await f.drain();
            // 3 s round with a 0.5 s wait for the user: 2.5 s of generation.
            expect(f.send.mock.calls.map(([body]) => body).filter(body => body.type === 'turn_duration')).toEqual([
                expect.objectContaining({ durationMs: 3_000, generationMs: 2_500, generationOutputTokens: 60 })
            ]);
        } finally { vi.useRealTimers(); }
    });

    describe('shared permission modes', () => {
    it('switches native auto-review on and back to the human reviewer', async () => {
        const f = await fixture();
        expect((await f.root.applySettings({ permissionMode: 'autoReview' })).applied.permissionMode).toBe('autoReview');
        expect(f.root.client).toMatchObject({ settings: { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', sandboxPolicy: { type: 'workspaceWrite' } } });
        expect((await f.root.applySettings({ permissionMode: 'default' })).applied.permissionMode).toBe('default');
        expect(f.root.client).toMatchObject({ settings: { approvalsReviewer: 'user' } });
    });
});

describe('shared plan actions', () => {
    it('allows the Hub retry callback to resubmit input after a failed preflight read', async () => {
        const f = await fixture();
        await f.root.activate();
        const original = f.root.client.request.bind(f.root.client);
        let failLookup = true;
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            if (method === 'thread/queue/list' && failLookup) {
                failLookup = false;
                throw new Error('preflight read failed');
            }
            return original(method, params);
        });
        f.submit('retry me', 'retry-id');
        await vi.waitFor(() => expect(f.events).toHaveBeenCalledWith({
            type: 'message', message: expect.stringContaining('preflight read failed')
        }));
        expect(f.native.queue).toHaveLength(0);
        await expect(f.retry('retry-id')).resolves.toBe(true);
        f.submit('retry me', 'retry-id');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        await expect(f.retry('retry-id')).resolves.toBe(false);
    });

    it('applies remote change_title as metadata.name then lets native terminal rename win', async () => {
        const f = await fixture();
        const item = { id: 'title', type: 'mcpToolCall', server: 'hapi', tool: 'change_title',
            arguments: { title: 'Remote title' }, status: 'completed', result: { content: [], isError: false } };
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'turn', item });
        await vi.waitFor(() => expect(f.metadata().name).toBe('Remote title'));
        f.native.notify('thread/name/updated', { threadId: 'thread', threadName: 'Terminal title' });
        await vi.waitFor(() => expect(f.metadata().name).toBe('Terminal title'));
        await f.root.refresh();
        expect(f.metadata().name).toBe('Terminal title');
    });

    it('preserves content while native turns, mode changes and disconnects withdraw controls', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        expect(f.state().codexPlanProposalId).toBe(id);
        expect(f.state().requests).toEqual({});
        await f.root.applySettings({ collaborationMode: 'default' });
        expect(f.state().codexPlanProposalId).toBeNull();
        await f.root.applySettings({ collaborationMode: 'plan' });
        expect(f.state().codexPlanProposalId).toBe(id);
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().codexPlanProposalId).toBeNull();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'new' } });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'plan-turn', status: 'completed' } });
        expect(f.state().codexPlanProposalId).toBeNull();
        expect(f.send.mock.calls.some(([message]) => message.input?.plan === '# Implement me')).toBe(true);
    });

    it.each(['failed', 'interrupted'])('does not offer a proposal from a %s turn', async status => {
        const f = await fixture();
        await completePlan(f, status);
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('uses only the latest root turn when replaying history', async () => {
        const f = await fixture();
        const id = await completePlan(f);
        f.reconnect();
        await f.root.refresh();
        await vi.waitFor(() => expect(f.state().codexPlanProposalId).toBe(id));
        f.native.thread.turns.push({ id: 'new', status: 'completed', items: [] });
        await f.root.refresh();
        expect(f.state().codexPlanProposalId).toBeNull();
        f.native.notify('item/completed', { threadId: 'child', turnId: 'child-turn', item: { id: 'p', type: 'plan', text: 'child' } });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('switches mode and submits once across repeated Web actions and lost replies', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        const request = vi.spyOn(f.root.client, 'request');
        expect(await Promise.all([action(), action()])).toEqual([{ ok: true }, { ok: true }]);
        f.reconnect();
        expect(await action()).toEqual({ ok: true });
        expect(request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
        const settingsIndex = request.mock.calls.findIndex(([method]) => method === 'thread/settings/update');
        const queueIndex = request.mock.calls.findIndex(([method]) => method === 'thread/queue/add');
        expect(settingsIndex).toBeLessThan(queueIndex);
        expect(request.mock.calls[settingsIndex][1]).toMatchObject({ collaborationMode: { mode: 'default' } });
        expect(f.native.queue[0]).toMatchObject({ input: [{ type: 'text', text: 'Implement the plan.' }] });
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not let a slow history snapshot resurrect a plan after native continuation', async () => {
        const f = await fixture();
        await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        let release!: () => void;
        const blocked = new Promise<void>(resolve => { release = resolve; });
        let reading!: () => void;
        const started = new Promise<void>(resolve => { reading = resolve; });
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/read' && (params as { includeTurns?: boolean }).includeTurns) {
                reading(); await blocked;
            }
            return result;
        });
        const refresh = f.root.refresh();
        await started;
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal-continued' } });
        release(); await refresh;
        expect(f.state().codexPlanProposalId).toBeNull();
    });

    it('does not change mode when native input appears during the action preflight', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/queue/list') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id })).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(spy.mock.calls.some(([method]) => method === 'thread/settings/update')).toBe(false);
        expect(f.native.queue).toHaveLength(0);
    });

    it('rejects stale proposals and native activity arriving during the mode switch', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const action = (planId = id) => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId });
        expect(await action('old')).toMatchObject({ ok: false, code: 'stale_plan' });
        const request = f.root.client.request.bind(f.root.client);
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            if (method === 'thread/settings/update') f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'terminal' } });
            return result;
        });
        expect(await action()).toMatchObject({ ok: false, code: 'stale_plan' });
        expect(f.native.queue).toHaveLength(0);
    });

    it('does not resend an implementation with an unknown queue outcome', async () => {
        const f = await fixture();
        await f.root.activate();
        const id = await completePlan(f);
        const request = f.root.client.request.bind(f.root.client);
        const spy = vi.spyOn(f.root.client, 'request').mockImplementation(async (method, params) => {
            const result = await request(method, params);
            // An invalid response schema leaves delivery indeterminate even after acceptance.
            return method === 'thread/queue/add' ? {} : result;
        });
        const action = () => f.rpc.get(RPC_METHODS.ImplementCodexPlan)!({ planId: id });
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        f.native.queue = []; // Absence is not proof of cancellation or delivery.
        expect(await action()).toMatchObject({ ok: false, code: 'indeterminate' });
        expect(spy.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
    });
});

describe('shared steering availability', () => {
    it('keeps idle sessions online without polling usage or publishing agent-state updates', async () => {
        const f = await fixture();
        const requests = vi.spyOn(f.root.client, 'request');
        const heartbeat = vi.spyOn(f.root.session, 'keepAlive');
        const updates = f.updateState.mock.calls.length;
        vi.useFakeTimers();

        await f.root.activate();
        await vi.advanceTimersByTimeAsync(5 * 60_000);

        expect(heartbeat).toHaveBeenCalled();
        expect(requests).not.toHaveBeenCalled();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
    });

    it('publishes root turn transitions, ignores child turns, and clears on shutdown', async () => {
        const f = await fixture();
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'old-turn' } });
        expect(f.state().steeringActive).toBe(true);
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
        expect(f.state().steeringActive).toBe(false);
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next' } });
        f.root.stopAccepting();
        expect(f.state().steeringActive).toBe(false);
    });

    it('reconciles native and Hub reconnects without publishing on every refresh', async () => {
        const f = await fixture();
        const updates = f.updateState.mock.calls.length;
        await f.root.refresh(); await f.root.refresh();
        expect(f.updateState).toHaveBeenCalledTimes(updates);
        f.native.thread.turns = [{ id: 'busy', status: 'inProgress', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        f.native.initialized = false; f.native.abandoned();
        expect(f.state().steeringActive).toBe(false);
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(true));
        f.native.thread.turns = [{ id: 'busy', status: 'completed', items: [] }];
        f.reconnect();
        await vi.waitFor(() => expect(f.state().steeringActive).toBe(false));
    });

    it('confirms a pending stop before a stalled queue projection drains', async () => {
        const roots = new Map<string, SharedCodexRoot>();
        const finalize = vi.fn(async () => {});
        const archive = createRootArchive(roots, new WeakSet(), finalize);
        const f = await fixture(archive);
        roots.set(f.root.threadId, f.root);
        const queue = Promise.withResolvers<{ data: never[] }>();
        const started = Promise.withResolvers<void>();
        const reply = Promise.withResolvers<void>();
        vi.spyOn(f.root.client, 'request').mockImplementation(async method => {
            if (method === 'thread/queue/list') { started.resolve(); return queue.promise; }
            if (method === 'thread/archive') return reply.promise;
            throw new Error('Unexpected ' + method);
        });
        try {
            f.native.notify('thread/queue/changed', { threadId: 'thread' });
            await started.promise;
            const answer = { threadId: 'thread', turnId: 'turn', item: { type: 'agentMessage', id: 'answer', text: 'final reply' } };
            f.native.notify('item/completed', answer);
            f.native.notify('thread/started', { thread: { id: 'child', parentThreadId: 'thread' } });
            f.native.notify('item/completed', { ...answer, threadId: 'child', item: { ...answer.item, text: 'child reply' } });
            f.native.notify('item/completed', { ...answer, threadId: 'unrelated' });
            const stopping = archive.end(f.root);
            f.native.notify('thread/archived', { threadId: 'thread' });
            await new Promise(resolve => setImmediate(resolve));
            expect(finalize).toHaveBeenCalledExactlyOnceWith(f.root);
            await stopping;

            // Disconnect cancels outstanding native reads. Already received
            // transcript events must drain before the session closes.
            const death = vi.spyOn(f.session, 'sendSessionDeath');
            const closing = f.root.close(true);
            f.native.notify('item/completed', { ...answer, item: { ...answer.item, id: 'late' } });
            queue.reject(new Error('Shared Codex client detached'));
            await closing;
            expect(f.send.mock.calls.map(([body]) => body)).toMatchObject([
                { type: 'message', message: 'final reply' },
                { type: 'agent-run-trace', agentId: 'child', message: { message: 'child reply' } }
            ]);
            expect(f.root.client.request).not.toHaveBeenCalledWith('thread/read', expect.anything());
            expect(f.send.mock.invocationCallOrder.at(-1)).toBeLessThan(death.mock.invocationCallOrder[0]);
        } finally {
            queue.resolve({ data: [] });
            reply.resolve();
            await f.drain();
        }
    });

    it('only confirms an archive notification for the bound root', async () => {
        const end = vi.fn<RootHost['end']>(async () => {});
        const f = await fixture({ end });
        f.native.notify('thread/archived', {});
        f.native.notify('thread/archived', { threadId: 'other' });
        await f.drain();
        expect(end).not.toHaveBeenCalled();
        f.native.notify('thread/archived', { threadId: 'thread' });
        await f.drain();
        expect(end).toHaveBeenCalledExactlyOnceWith(f.root, false, 'archived');
    });

    it('ends the shared root on hub-archived metadata (#1911 C2 / AC6)', async () => {
        const end = vi.fn<RootHost['end']>(async () => {});
        const f = await fixture({ end });
        await f.root.activate();
        expect(f.hubArchivedListenerCount()).toBe(1);
        f.emitHubArchived();
        await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
        expect(end.mock.calls[0]?.[0]).toBe(f.root);
    });

    it('ends when hubArchived was latched before activate (production order, #1911 AC6)', async () => {
        // Bootstrap may refuse CAS / noteHubArchived before Codex bind+activate
        // registers controls — same late-listener miss as other flavors.
        const end = vi.fn<RootHost['end']>(async () => {});
        const f = await fixture({ hubArchived: true, end });
        await f.root.activate();
        await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
    });
});

describe('shared root Abort retains the native queue (control: no drain/resume policy change)', () => {
    it('turn/interrupts only the active turn and leaves native queued entries intact', async () => {
        const f = await fixture();
        await f.root.activate();
        const requests: Array<{ method: string; params: unknown }> = [];
        const client = f.root.client as unknown as { request(method: string, params?: Record<string, unknown>): Promise<unknown> };
        const origRequest = client.request.bind(client);
        client.request = async (method: string, params: Record<string, unknown> = {}) => {
            requests.push({ method, params });
            if (method === 'turn/interrupt') return {};
            return origRequest(method, params);
        };

        // Drive an active native turn.
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'turn-1' } });

        // A native queued submission is pending.
        await client.request('thread/queue/add', { clientUserMessageId: 'm1', input: [{ type: 'text', text: 'hi' }] });
        expect(f.native.queue.length).toBe(1);
        requests.length = 0;

        const abort = f.rpc.get(RPC_METHODS.Abort)!;
        await abort({});

        // Abort must call exactly one method — turn/interrupt for the active
        // turn — and must not drain, reset or replay the native queue.
        expect(requests).toEqual([{ method: 'turn/interrupt', params: { threadId: 'thread', turnId: 'turn-1' } }]);
        expect(f.native.queue.length).toBe(1);

        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'turn-1', status: 'interrupted' } });
    });

    it('does not call turn/interrupt when no turn is active, and leaves the queue untouched', async () => {
        const f = await fixture();
        await f.root.activate();
        const requests: Array<{ method: string; params: unknown }> = [];
        const client = f.root.client as unknown as { request(method: string, params?: Record<string, unknown>): Promise<unknown> };
        const origRequest = client.request.bind(client);
        client.request = async (method: string, params: Record<string, unknown> = {}) => {
            requests.push({ method, params });
            if (method === 'turn/interrupt') return {};
            return origRequest(method, params);
        };

        const abort = f.rpc.get(RPC_METHODS.Abort)!;
        await abort({});

        expect(requests.filter((r) => r.method === 'turn/interrupt')).toEqual([]);
        expect(f.native.queue.length).toBe(0);
    });
});


describe('batch history fork boundaries', () => {
    it.each([1, 2])('forks at the first original member of a %i-member accepted batch', async count => {
        const create = vi.fn().mockResolvedValue({
            threadId: 'child-thread', session: { sessionId: 'child-session' }, initialSettings: vi.fn()
        });
        const f = await fixture({ create });
        await f.root.activate();
        f.submit('A', 'original-A');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        if (count === 2) {
            vi.spyOn(f.root.client, 'request').mockImplementation(async (method, raw) => {
                const params = raw as Record<string, unknown>;
                if (method === 'thread/queue/list') return { data: f.native.queue } as never;
                if (method === 'thread/queue/update') {
                    f.native.queue[0].input = params.input;
                    return { queuedSubmission: f.native.queue[0] } as never;
                }
                if (method === 'thread/read') return { thread: structuredClone(f.native.thread) } as never;
                throw new Error(`Unexpected ${method}`);
            });
            f.submit('B', 'original-B');
            await vi.waitFor(() => expect(f.native.queue[0].input).toEqual([{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }]));
        }
        const item = { id: 'user-batch', type: 'userMessage',
            clientId: f.native.queue[0].clientUserMessageId, content: f.native.queue[0].input };
        f.native.thread.turns.push({ id: 'batch-turn', status: 'completed', items: [item] });
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'batch-turn', item });
        await vi.waitFor(() => expect(f.metadata().conversationHistoryPoints?.['original-A']).toBe(true));
        const fork = f.rpc.get(RPC_METHODS.ForkConversation)!;
        expect(await fork({ messageLocalId: 'original-A' })).toEqual({ nativeSessionId: 'child-thread', sessionId: 'child-session' });
        expect(create).toHaveBeenCalledWith('thread/fork', expect.objectContaining({ threadId: 'thread', beforeTurnId: 'batch-turn' }), f.root);
        if (count === 2) {
            await expect(fork({ messageLocalId: 'original-B' })).rejects.toThrow('Cannot cut inside');
        }
        item.content = [{ type: 'text', text: 'unmatched native content' }];
        await expect(fork({ messageLocalId: 'original-A' })).rejects.toThrow('Cannot cut inside');
    });
});

describe('latest completed list fork', () => {
    it('uses an inclusive fixed cutoff while later source turns advance', async () => {
        const initialSettings = vi.fn(async () => {});
        const create = vi.fn<RootHost['create']>(async (_method, params) => {
            expect(params).toMatchObject({ threadId: 'thread', lastTurnId: 'two' });
            expect(params).not.toHaveProperty('beforeTurnId');
            f.native.thread.turns.push({ id: 'later', status: 'inProgress', items: [] });
            return { threadId: 'child', session: { sessionId: 'child-session' }, initialSettings,
                readThread: async () => ({ turns: f.native.thread.turns.slice(0, 2) }) } as unknown as SharedCodexRoot;
        });
        const f = await fixture({ create });
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [{ id: 'u3', type: 'userMessage', clientId: 'running', content: [{ type: 'text', text: 'running prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(true);
        const request = vi.spyOn(f.root.client, 'request');
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ latestCompleted: true })).resolves.toEqual({
            nativeSessionId: 'child', sessionId: 'child-session', completedTurnId: 'two'
        });
        expect(create).toHaveBeenCalledTimes(1);
        expect(f.state().steeringActive).toBe(true);
        expect(request.mock.calls.some(([method]) => method === 'turn/interrupt')).toBe(false);
    });
    it('refuses empty, unknown and mixed boundary requests before mutation', async () => {
        const create = vi.fn<RootHost['create']>();
        const f = await fixture({ create }); await f.root.activate();
        const fork = f.rpc.get(RPC_METHODS.ForkConversation)!;
        await expect(fork({ latestCompleted: true })).rejects.toThrow('No completed');
        f.native.thread.turns = [{ id: 'bad', status: 'unknown', items: [] }];
        await expect(fork({ latestCompleted: true })).rejects.toThrow('prefix');
        await expect(fork({ latestCompleted: true, messageLocalId: 'first' })).rejects.toThrow();
        expect(create).not.toHaveBeenCalled();
    });
});

describe('fork preview boundary answers', () => {
    const preview = async (f: Awaited<ReturnType<typeof fixture>>, raw: unknown) =>
        f.rpc.get(RPC_METHODS.PreviewForkBoundary)!(raw);

    it('publishes the forkPreview capability for the shared runtime', async () => {
        const f = await fixture();
        await f.root.refresh(); await f.root.activate();
        expect(f.metadata().capabilities?.conversationHistory?.forkPreview).toBe(true);
    });

    it('answers the latestCompleted preview with the completed cutoff and the excluded user row', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [{ id: 'u3', type: 'userMessage', clientId: 'running', content: [{ type: 'text', text: 'running prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'latestCompleted' })).resolves.toEqual({
            nativeTurnId: 'two', cutBeforeLocalId: 'running'
        });
    });

    it('excludes a failed trailing turn from the running-source preview', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'failed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'latestCompleted' })).resolves.toEqual({
            nativeTurnId: 'one', cutBeforeLocalId: 'second'
        });
    });

    it('answers an idle current preview with the last turn and no cut', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'current' })).resolves.toEqual({ nativeTurnId: 'two' });
        await expect(preview(f, { mode: 'current' })).resolves.not.toHaveProperty('cutBeforeLocalId');
    });

    it('omits the idle-current pin when the pinned prefix is not terminal', async () => {
        const f = await fixture();
        // A turn left 'unknown' in the rollout (e.g. a crashed write) is not
        // adopted as the running turn, so the idle branch pins the last turn.
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'unknown', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        // Confirm verifies the pinned turn's prefix and would reject this
        // fork; the preview must not answer a pin the confirm refuses. An
        // unpinned answer keeps preview and confirm on the same whole-history
        // cut.
        await expect(preview(f, { mode: 'current' })).resolves.toEqual({});
    });

    it('omits the idle-current pin when a middle turn is unfinished', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'unknown', items: [] },
            { id: 'three', status: 'completed', items: [{ id: 'u3', type: 'userMessage', clientId: 'third', content: [{ type: 'text', text: 'third prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'current' })).resolves.toEqual({});
    });

    it('reads the native thread once for a message preview', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        const read = vi.spyOn(f.root, 'readThread');
        await preview(f, { mode: 'message', messageLocalId: 'second' });
        expect(read).toHaveBeenCalledTimes(1);
    });

    it('answers an empty thread current preview without a pin', async () => {
        const f = await fixture();
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'current' })).resolves.toEqual({});
    });

    it('answers a current preview with the completed cut once a turn starts running', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [{ id: 'u3', type: 'userMessage', clientId: 'running', content: [{ type: 'text', text: 'running prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'current' })).resolves.toEqual({
            nativeTurnId: 'two', cutBeforeLocalId: 'running'
        });
    });

    it('answers a message preview with the pinned predecessor turn and the excluded row', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'message', messageLocalId: 'second' })).resolves.toEqual({
            nativeTurnId: 'one', cutBeforeLocalId: 'second'
        });
    });

    it('answers a first-turn message preview without a pin', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'message', messageLocalId: 'first' })).resolves.toEqual({
            cutBeforeLocalId: 'first'
        });
    });

    it('refuses a message preview inside a steered turn or without native history', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [
                { id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] },
                { id: 'u2', type: 'userMessage', clientId: 'steer' }
            ] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(preview(f, { mode: 'message', messageLocalId: 'steer' })).rejects.toThrow('first message');
        await expect(preview(f, { mode: 'message', messageLocalId: 'unknown' })).rejects.toThrow('native history point');
    });

    it('refuses a message preview whose completed-turn prefix contains a running turn', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'inProgress', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        // ForkConversation refuses this boundary after the confirm; the
        // preview must refuse it with the same rule before the user commits.
        await expect(preview(f, { mode: 'message', messageLocalId: 'second' }))
            .rejects.toThrow('Historical fork requires a completed turn and history prefix');
    });

    it('skips an empty-text userMessage when naming the excluded boundary row', async () => {
        const f = await fixture();
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [{ id: 'u3', type: 'userMessage', clientId: 'running', content: [] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        // An empty-text user message never reaches the hub transcript, so
        // naming it as the cut would make the hub preview throw
        // 'Fork boundary message not found'.
        await expect(preview(f, { mode: 'latestCompleted' })).resolves.toEqual({ nativeTurnId: 'two' });
    });

    it('names the original member id when the first excluded turn was queued as a batch', async () => {
        const create = vi.fn().mockResolvedValue({
            threadId: 'child-thread', session: { sessionId: 'child-session' }, initialSettings: vi.fn()
        });
        const f = await fixture({ create });
        await f.root.activate();
        f.submit('A', 'original-A');
        await vi.waitFor(() => expect(f.native.queue).toHaveLength(1));
        vi.spyOn(f.root.client, 'request').mockImplementation(async (method, raw) => {
            const params = raw as Record<string, unknown>;
            if (method === 'thread/queue/list') return { data: f.native.queue } as never;
            if (method === 'thread/queue/update') {
                f.native.queue[0].input = params.input;
                return { queuedSubmission: f.native.queue[0] } as never;
            }
            if (method === 'thread/read') return { thread: structuredClone(f.native.thread) } as never;
            throw new Error(`Unexpected ${method}`);
        });
        f.submit('B', 'original-B');
        await vi.waitFor(() => expect(f.native.queue[0].input).toEqual([{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }]));
        const batchItem = { id: 'user-batch', type: 'userMessage',
            clientUserMessageId: f.native.queue[0].clientUserMessageId, content: f.native.queue[0].input };
        // The native client id of a queued batch is synthetic; the hub rows are
        // keyed by the original member ids.
        expect(f.native.queue[0].clientUserMessageId).toMatch(/^hapi-batch-/);
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'inProgress', items: [batchItem] }
        ];
        f.native.notify('item/completed', { threadId: 'thread', turnId: 'two', item: batchItem });
        await vi.waitFor(() => expect(f.metadata().conversationHistoryPoints?.['original-A']).toBe(true));
        await expect(preview(f, { mode: 'latestCompleted' })).resolves.toEqual({
            nativeTurnId: 'one', cutBeforeLocalId: 'original-A'
        });
        // The confirm must accept the same hub row once the batch turn completes.
        f.native.thread.turns[1].status = 'completed';
        const fork = f.rpc.get(RPC_METHODS.ForkConversation)!;
        await expect(fork({ messageLocalId: 'original-A' })).resolves.toEqual({
            nativeSessionId: 'child-thread', sessionId: 'child-session'
        });
        expect(create).toHaveBeenCalledWith('thread/fork', expect.objectContaining({ threadId: 'thread', beforeTurnId: 'two' }), f.root);
    });
});

describe('pinned fork confirm', () => {
    it('forks through the previewed turn while the source advances past it', async () => {
        const initialSettings = vi.fn(async () => {});
        const create = vi.fn<RootHost['create']>(async (_method, params) => {
            expect(params).toMatchObject({ threadId: 'thread', lastTurnId: 'two' });
            return { threadId: 'child', session: { sessionId: 'child-session' }, initialSettings,
                readThread: async () => ({ turns: [{ id: 'one' }, { id: 'two' }] }) } as unknown as SharedCodexRoot;
        });
        const f = await fixture({ create });
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] },
            { id: 'two', status: 'completed', items: [{ id: 'u2', type: 'userMessage', clientId: 'second', content: [{ type: 'text', text: 'second prompt' }] }] },
            { id: 'three', status: 'inProgress', items: [] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ lastTurnId: 'two' })).resolves.toEqual({
            nativeSessionId: 'child', sessionId: 'child-session', completedTurnId: 'two'
        });
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('rejects the confirm when the pinned turn left the native history', async () => {
        const create = vi.fn<RootHost['create']>();
        const f = await fixture({ create });
        f.native.thread.turns = [
            { id: 'one', status: 'completed', items: [{ id: 'u1', type: 'userMessage', clientId: 'first', content: [{ type: 'text', text: 'first prompt' }] }] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ lastTurnId: 'gone' }))
            .rejects.toThrow('no longer part of the native history');
        expect(create).not.toHaveBeenCalled();
    });

    it('rejects the confirm when the pinned prefix is no longer complete', async () => {
        const create = vi.fn<RootHost['create']>();
        const f = await fixture({ create });
        f.native.thread.turns = [
            { id: 'one', status: 'unknown', items: [] },
            { id: 'two', status: 'completed', items: [] }
        ];
        await f.root.refresh(); await f.root.activate();
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ lastTurnId: 'two' }))
            .rejects.toThrow('no longer has a completed native history prefix');
        expect(create).not.toHaveBeenCalled();
    });

    it('keeps latestCompleted rejections when the pin is absent', async () => {
        const create = vi.fn<RootHost['create']>();
        const f = await fixture({ create }); await f.root.activate();
        await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ latestCompleted: true })).rejects.toThrow('No completed');
        expect(create).not.toHaveBeenCalled();
    });
});

describe('completed native prefix validation', () => {
    it('rejects duplicate or unknown native turn identities and states', () => {
        expect(() => latestCompletedForkCutoff([{ id: 'one', status: 'completed' }, { id: 'one', status: 'inProgress' }])).toThrow('ambiguous');
        expect(() => latestCompletedForkCutoff([{ id: 'one', status: 'unknown' }, { id: 'two', status: 'completed' }])).toThrow('prefix');
        expect(() => latestCompletedForkCutoff([{ status: 'completed' }])).toThrow('ambiguous');
    });
    it('uses the last completed turn and excludes a failed trailing turn', () => {
        expect(latestCompletedForkCutoff([{ id: 'one', status: 'completed' }, { id: 'two', status: 'failed' }, { id: 'three', status: 'inProgress' }])).toBe('one');
        expect(latestCompletedForkCutoff([{ id: 'one', status: 'completed' }, { id: 'two', status: 'completed' }])).toBe('two');
    });
});

it('closes a native child whose inherited prefix does not match the requested cutoff', async () => {
    const child = { threadId: 'wrong-child', session: { sessionId: 'wrong-session' },
        readThread: async () => ({ turns: [{ id: 'one' }, { id: 'running' }] }) } as unknown as SharedCodexRoot;
    const end = vi.fn(async () => {});
    const create = vi.fn<RootHost['create']>(async () => child);
    const f = await fixture({ create, end });
    f.native.thread.turns = [{ id: 'one', status: 'completed', items: [] }, { id: 'running', status: 'inProgress', items: [] }];
    await f.root.refresh(); await f.root.activate();
    await expect(f.rpc.get(RPC_METHODS.ForkConversation)!({ latestCompleted: true })).rejects.toThrow('does not match');
    expect(end).toHaveBeenCalledWith(child);
    expect(f.state().steeringActive).toBe(true);
});

describe('completed fork capability snapshot races', () => {
    it('ignores an in-progress snapshot returned after completion and the next turn start', async () => {
        const f = await fixture();
        f.native.thread.turns = [{ id: 'one', status: 'inProgress', items: [] }];
        await f.root.refresh();
        const snapshot = structuredClone(f.native.thread);
        let release!: () => void;
        const read = vi.spyOn(f.root, 'readThread').mockImplementationOnce(async () => {
            await new Promise<void>(resolve => { release = resolve; });
            return snapshot;
        });
        const refresh = f.root.refresh();
        await vi.waitFor(() => expect(release).toBeDefined());
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'one', status: 'completed' } });
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'two', status: 'inProgress' } });
        await f.drain();
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(true);
        release(); await refresh; read.mockRestore();
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(true);
        expect(f.state().steeringActive).toBe(true);
    });
    it('rechecks the revision when a queued snapshot metadata updater executes', async () => {
        const f = await fixture();
        f.native.thread.turns = [{ id: 'one', status: 'completed', items: [] }];
        await f.root.refresh();
        f.native.thread.turns = [{ id: 'two', status: 'inProgress', items: [] }];
        const original = f.session.updateMetadata.bind(f.session);
        let delayed: Parameters<ApiSessionClient['updateMetadata']>[0] | undefined;
        const update = vi.spyOn(f.session, 'updateMetadata').mockImplementation(fn => {
            if (!delayed) { delayed = fn; return; }
            return original(fn);
        });
        await f.root.refresh();
        expect(delayed).toBeDefined();
        update.mockRestore();
        f.native.notify('turn/completed', { threadId: 'thread', turn: { id: 'two', status: 'completed' } });
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'three', status: 'inProgress' } });
        await f.drain();
        original(delayed!);
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(true);
    });
});

for (const queued of [false, true]) {
    it(`retains completed-history discovery when only turn/start intervenes (${queued ? 'queued updater' : 'delayed read'})`, async () => {
        const f = await fixture();
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(false);
        f.native.thread.turns = [{ id: 'historical', status: 'completed', items: [] }];
        const original = f.session.updateMetadata.bind(f.session);
        let delayed: Parameters<ApiSessionClient['updateMetadata']>[0] | undefined;
        let release!: () => void;
        const spy = queued ? vi.spyOn(f.session, 'updateMetadata').mockImplementation(fn => {
            if (!delayed) { delayed = fn; return; }
            return original(fn);
        }) : vi.spyOn(f.root, 'readThread').mockImplementationOnce(async () => {
            await new Promise<void>(resolve => { release = resolve; });
            return { turns: [{ id: 'historical', status: 'completed', items: [] }] };
        });
        const refresh = f.root.refresh();
        if (queued) await refresh;
        else await vi.waitFor(() => expect(release).toBeDefined());
        spy.mockRestore();
        f.native.notify('turn/started', { threadId: 'thread', turn: { id: 'next', status: 'inProgress' } });
        await f.drain();
        if (queued) original(delayed!);
        else { release(); await refresh; }
        expect(f.metadata().capabilities?.conversationHistory?.forkLatestCompleted).toBe(true);
        expect(f.state().steeringActive).toBe(true);
    });
}

it('splits queued user messages across a settings-changing slash command', async () => {
    const f = await fixture();
    await f.root.activate();
    // All three callbacks fire before the serial work queue reaches them: the
    // batch key for 'done' must be computed when it enqueues (after /plan
    // updated the settings), not when its callback arrived.
    f.submit('hello', 'm1');
    f.submit('/plan', 'cmd');
    f.submit('done', 'm2');
    await vi.waitFor(() => expect(f.native.queue.length).toBe(2));
    const texts = f.native.queue.map(entry => {
        const input = entry.input as Array<{ text?: string }> | { content?: Array<{ text?: string }> } | string;
        const text = Array.isArray(input)
            ? input.map(part => part.text ?? '').join('')
            : typeof input === 'string' ? input : input.content?.map(part => part.text ?? '').join('') ?? '';
        return text;
    });
    // 'done' must NOT merge into 'hello' across the collaboration-mode change.
    expect(texts[0]).not.toContain('done');
    expect(texts[0]).toContain('hello');
    expect(texts[1]).toContain('done');
});

describe('prompt hook block', () => {
    const reason = 'Codex plan allowance at or below 1%. Wait for the limit to reset.';
    const run = (status: string, eventName = 'userPromptSubmit') => ({
        id: 'user-prompt-submit:0:/hooks.json', eventName, handlerType: 'command', executionMode: 'sync', scope: 'turn',
        status, statusMessage: 'Checking Codex quota', entries: status === 'blocked' ? [{ kind: 'feedback', text: reason }] : []
    });
    /** The observed Codex 0.177.3 order for a queued prompt its hook discards. */
    async function blockedTurn(f: Awaited<ReturnType<typeof fixture>>, hook: ReturnType<typeof run>) {
        f.native.queue = [];
        f.native.notify('thread/queue/changed', { threadId: 'thread' });
        const turn = { id: 't1', status: 'inProgress', items: [] };
        f.native.notify('turn/started', { threadId: 'thread', turn });
        f.native.notify('hook/completed', { threadId: 'thread', turnId: 't1', run: hook });
        f.native.notify('turn/completed', { threadId: 'thread', turn: { ...turn, status: 'completed' } });
        await f.drain();
    }

    it('shows the hook reason as a session notice and keeps the vanished input unresolved', async () => {
        const f = await fixture();
        await f.root.activate();
        f.submit('A', 'local-a');
        await vi.waitFor(async () => expect((await f.ledger()).entries['local-a']?.state).toBe('queued'));
        await blockedTurn(f, run('blocked'));
        expect(f.events).toHaveBeenCalledWith({ type: 'message', message: `A prompt hook blocked a Codex turn: ${reason}` });
        // No native evidence ties the turn to this submission: never a guessed outcome.
        expect((await f.ledger()).entries['local-a'].state).toBe('unknown');
        expect(f.consumed).not.toHaveBeenCalled();
    });

    it('reports only the feedback entry, not warnings or context that precede it', async () => {
        const f = await fixture();
        await f.root.activate();
        await blockedTurn(f, { ...run('blocked'), entries: [
            { kind: 'warning', text: 'w'.repeat(2_000) }, { kind: 'context', text: 'extra context' }, { kind: 'feedback', text: reason }
        ] });
        expect(f.events).toHaveBeenCalledWith({ type: 'message', message: `A prompt hook blocked a Codex turn: ${reason}` });
    });

    it.each([['an allowed prompt', run('completed')], ['a block from another hook event', run('blocked', 'stop')]])(
        'posts nothing for %s', async (_, hook) => {
            const f = await fixture();
            await f.root.activate();
            await blockedTurn(f, hook);
            expect(f.events.mock.calls.map(([event]) => event).filter(event => String(event.message ?? '').includes('prompt hook'))).toEqual([]);
        });
});
