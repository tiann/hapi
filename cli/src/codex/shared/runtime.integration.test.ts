import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { AgentState, Metadata } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import { CodexAppServerClient } from '../codexAppServerClient';
import { initializeSharedClient } from './launch';
import { record } from './gateway';
import { isProcessAlive } from '@/utils/process';
import { notifyRunnerSessionStarted } from '@/runner/controlClient';
import { asyncQuestionsForItem } from './asyncQuestions';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';

const state = vi.hoisted(() => ({ home: '', sessions: new Map<string, MockSession>(), beforeBootstrap: undefined as (() => Promise<void>) | undefined }));
const BOOTSTRAP_START_MARKER = vi.hoisted(() => 'Tue Sep 29 09:00:00 2026');
class MockSession extends EventEmitter {
    readonly sessionId = randomUUID();
    state: AgentState = { requests: { 'old-worker': { tool: 'request_user_input', arguments: {}, createdAt: 0 } } }; metadata: Metadata;
    messages: unknown[] = []; consumed: string[] = []; dead = false;
    user?: (message: { content: { text: string } }, id?: string) => void;
    rpc = new Map<string, (params: unknown) => Promise<unknown>>();
    rpcHandlerManager = { registerHandler: (name: string, fn: (params: unknown) => Promise<unknown>) => { this.rpc.set(name, fn); } };
    constructor(cwd: string) { super(); this.metadata = { path: cwd, host: 'test', hostPid: process.pid, machineId: 'test', flavor: 'codex', capabilities: { concurrentClients: true } }; }
    getMetadata() { return this.metadata; }
    updateMetadata(fn: (m: Metadata) => Metadata) { this.metadata = fn(this.metadata); }
    updateAgentState(fn: (s: AgentState) => AgentState) { this.state = fn(this.state); }
    onUserMessage(fn: MockSession['user']) { this.user = fn; }
    onCancelQueuedMessage() {} onRetryQueuedMessage() {} onReconnect() {}
    sendUserMessage(text: string) { this.messages.push({ user: text }); }
    sendAgentMessage(body: unknown) { this.messages.push(body); }
    sendSessionEvent(body: unknown) { this.messages.push(body); }
    emitMessagesConsumed(ids: string[]) { this.consumed.push(...ids); }
    emitSteerIndeterminate() {} keepAlive() {} emitSessionReady() {}
    async setSteerDeliveryState() { return true; }
    syncNativeQueuedMessage() {}
    sendSessionDeath() { this.dead = true; } async flush() {} close() {} isPending() { return false; }
}
vi.mock('@/configuration', () => ({ configuration: { get happyHomeDir() { return state.home; }, apiUrl: 'http://mock-hub', cliApiToken: 'test' } }));
vi.mock('@/ui/logger', () => ({ logger: { debug: (...args: unknown[]) => { if (process.env.HAPI_DEBUG_SHARED_TEST) console.log(...args); }, warn: vi.fn(), info: vi.fn(), debugLargeJson: vi.fn() } }));
vi.mock('@/agent/sessionFactory', () => ({ bootstrapSession: async (options: { workingDirectory: string; flavor: Metadata['flavor']; metadataOverrides: Partial<Metadata> }) => {
    await state.beforeBootstrap?.();
    const session = new MockSession(options.workingDirectory); session.metadata = { ...session.metadata, flavor: options.flavor, ...options.metadataOverrides };
    state.sessions.set(session.sessionId, session);
    // session.getMetadata() is the hub's view; a hub without the field strips
    // hostStartMarker, so only the local bootstrap metadata still carries it.
    return { session: session as unknown as ApiSessionClient, sessionInfo: { id: session.sessionId, namespace: 'test' }, metadata: { ...session.metadata, hostStartMarker: BOOTSTRAP_START_MARKER },
        workingDirectory: options.workingDirectory, machineId: 'test', startedBy: 'terminal', api: {} };
}, bootstrapExistingSession: vi.fn() }));
vi.mock('@/runner/controlClient', () => ({ notifyRunnerSessionStarted: vi.fn(async () => ({})) }));
vi.mock('../utils/buildHapiMcpBridge', () => ({ buildHapiMcpBridge: async () => ({ server: { url: 'http://unused', stop() {} }, mcpServers: {} }) }));

it.skipIf(process.env.HAPI_RUN_SHARED_DCL_TESTS !== '1')('keeps DCL live identities through a cold runtime resume', async () => {
    const home = await mkdtemp(join(tmpdir(), 'hapi-dcl-'));
    const data = join(home, 'data'); const cwd = join(home, 'work');
    const http = createServer((req, res) => {
        req.resume();
        if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
        const chunk = { id: randomUUID(), object: 'chat.completion.chunk', model: 'fixture', created: 1 };
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'DCL reply' }, null], [{}, 'stop']]) {
            res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
        }
        res.end('data: [DONE]\n\n');
    });
    try {
        await mkdir(join(data, 'config'), { recursive: true }); await mkdir(cwd);
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(data, 'config/config.json'), JSON.stringify({ providers: [{
            id: 'mock', name: 'Mock', provider_type: 'openai', api_key: 'fixture-only', enabled: true, is_default: true,
            settings: {}, supports_web_search: false, base_url: `http://127.0.0.1:${port}/v1`,
            models: [{ id: 'fixture', name: 'Fixture', enabled: true, reasoning: true, thinking_level_map: { high: 'high' },
                supports_text: true, supports_streaming: true, supports_tools: true }]
        }] }));
        vi.stubEnv('HOME', home); vi.stubEnv('DEEPSEEK_CODE_DATA_DIR', data);
        const { runSharedRuntime } = await import('./runtime');
        const items: Record<string, unknown>[] = [];
        let turnId: unknown; let resumeSessionId: string | undefined;
        for (const phase of ['start', 'resume']) {
            // Use a fresh hub registry on the second start, keeping only DCL's store.
            state.home = join(home, phase);
            let ready!: (value: import('./runtime').RuntimeReady) => void;
            const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
            const abort = new AbortController();
            const running = runSharedRuntime({ flavor: 'dcl', workingDirectory: cwd, resumeSessionId }, ready, abort.signal);
            let client: CodexAppServerClient | undefined;
            try {
                const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Early stop'); })]);
                const web = state.sessions.get(sessionId)!;
                const threadId = runtime.sessions[sessionId].threadId;
                expect(web.metadata.flavor).toBe('dcl'); expect(web.metadata.dclSessionId).toBe(threadId);
                expect(web.metadata.codexSessionId).toBeUndefined();
                client = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
                client.setNotificationHandler((method, params) => {
                    const value = record(params);
                    if (method === 'item/completed') items.push(record(value.item));
                    if (method === 'turn/completed') turnId = record(value.turn).id;
                });
                await initializeSharedClient(client);
                await client.request('thread/resume', { threadId });
                if (!resumeSessionId) {
                    const configure = web.rpc.get(RPC_METHODS.SetSessionConfig)!;
                    await configure({ permissionMode: 'read-only', modelReasoningEffort: 'high' });
                    await configure({ permissionMode: 'plan' });
                    await configure({ modelReasoningEffort: null });
                    expect(await client.request('thread/resume', { threadId })).toMatchObject({
                        permissionMode: 'plan', reasoningEffort: null, sandbox: { type: 'workspaceWrite' }
                    });
                    web.user?.({ content: { text: 'Hello' } }, 'phone-1');
                    await vi.waitFor(() => expect(turnId).toBeTruthy(), { timeout: 15_000 });
                    await vi.waitFor(() => expect(web.consumed).toContain('phone-1'));
                    expect(items.map(i => i.type)).toEqual(['userMessage', 'agentMessage']);
                    expect(items[0].clientId).toBeTruthy(); expect(items[1].text).toBe('DCL reply');
                    resumeSessionId = threadId;
                }
                expect(threadId).toBe(resumeSessionId);
                const history = record(record(await client.request('thread/read', { threadId, includeTurns: true })).thread);
                expect(history.turns).toMatchObject([{ id: turnId, status: 'completed', items: items.map(i => ({
                    id: i.id, type: i.type, ...(i.clientId ? { clientId: i.clientId } : {})
                })) }]);
            } finally { await client?.disconnect(); abort.abort(); await running; }
        }
    } finally {
        http.closeAllConnections(); http.close(); vi.unstubAllEnvs(); state.sessions.clear();
        await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
}, 60_000);

// Explicit opt-in: installed official binary, entirely isolated CODEX_HOME, mock Responses API only.
describe.skipIf(process.env.HAPI_RUN_SHARED_CODEX_TESTS !== '1')('installed Codex shared runtime', () => {
    afterEach(() => { vi.unstubAllEnvs(); state.sessions.clear(); state.beforeBootstrap = undefined; });
    it('projects native async questions and delivers answers during generation and after completion', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-async-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        const modelRequests: Record<string, unknown>[] = [];
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const questions = [{ title: 'Which client?', options: ['Web', 'Terminal'] }, { title: 'Any details?' }];
        const http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.on('end', () => { void (async () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                modelRequests.push(record(JSON.parse(Buffer.concat(chunks).toString())));
                const count = modelRequests.length;
                if (count === 2) await gate;
                const id = randomUUID();
                const item = count === 1 ? { type: 'function_call', call_id: 'call_async', name: 'request_user_input_async', arguments: JSON.stringify({ questions }) }
                    : { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'MOCK DONE' }] };
                const events = [{ type: 'response.created', response: { id } }, { type: 'response.output_item.done', item },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
            })(); });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        // This model's bundled tool catalog includes request_user_input_async.
        // All Responses traffic goes to the isolated mock; no model credentials.
        await writeFile(join(ch, 'config.toml'), `model = "gpt-6.1-sol"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[features]\nsend_message_to_user_async = true\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        let client: CodexAppServerClient | undefined;
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const threadId = runtime.sessions[sessionId].threadId;
            const web = state.sessions.get(sessionId)!;
            client = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
            const nativeRequests = vi.fn(); client.setServerRequestHandler(nativeRequests); await initializeSharedClient(client);
            await client.request('thread/resume', { threadId });
            web.user?.({ content: { text: 'ASK ASYNC' } }, 'async-prompt');
            await vi.waitFor(() => expect(Object.keys(web.state.requests ?? {})).toHaveLength(2), { timeout: 15_000 });
            expect(nativeRequests).not.toHaveBeenCalled();
            const [choice, details] = asyncQuestionsForItem(threadId, { type: 'agentMessage', id: 'call_async', delivery: 'async', questions });
            expect(web.messages).toContainEqual(expect.objectContaining({ type: 'tool-call', name: 'request_user_input', callId: choice.id }));
            await vi.waitFor(() => expect(modelRequests.length).toBe(2));
            await web.rpc.get('permission')!({ id: choice.id, approved: true, answers: { [choice.questionItemId]: ['Web'] } });
            release();
            await vi.waitFor(() => expect(web.state.completedRequests?.[choice.id]?.status).toBe('resolved'), { timeout: 15_000 });
            await vi.waitFor(() => expect(web.state.steeringActive).toBe(false), { timeout: 15_000 });
            expect(web.state.requests?.[details.id]).toBeDefined();
            await web.rpc.get('permission')!({ id: details.id, approved: true, answers: { [details.questionItemId]: ['user_note: From mobile'] } });
            await vi.waitFor(() => expect(web.state.completedRequests?.[details.id]?.status).toBe('resolved'), { timeout: 15_000 });
            await vi.waitFor(() => expect(web.messages).toContainEqual({ user: 'Any details?\nFrom mobile' }));
            await vi.waitFor(() => expect(JSON.stringify(modelRequests)).toContain('From mobile'), { timeout: 15_000 });
            expect(JSON.stringify(modelRequests)).toContain('send_user_message_question_reply');
            const history = record(record(await client.request('thread/read', { threadId, includeTurns: true })).thread);
            const items = (history.turns as Array<{ items: unknown[] }>).flatMap(turn => turn.items);
            expect(items).toContainEqual(expect.objectContaining({ type: 'agentMessage', id: 'call_async', delivery: 'async',
                questions: [{ title: 'Which client?', options: ['Web', 'Terminal'] }, { title: 'Any details?', options: null }] }));
            expect(Object.keys(web.state.requests ?? {})).toHaveLength(0);
        } finally {
            release(); abort.abort(); await running.catch(() => {}); await client?.disconnect();
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
    it('reports a queued prompt blocked by a UserPromptSubmit hook with its reason', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-hook-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        const modelRequests: unknown[] = [];
        const http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.on('end', () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                modelRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
                const id = randomUUID();
                const events = [{ type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'MOCK ANSWER' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        // Blocks only prompts containing BLOCK ME, like a quota guard returning {"decision":"block"}.
        // Codex trusts a hook by a content hash, which does not include the hooks.json path.
        const command = `/bin/sh -c 'if grep -q "BLOCK ME"; then printf "%s\\n" "{\\"decision\\":\\"block\\",\\"reason\\":\\"HAPI test hook: wait for reset.\\"}"; fi'`;
        await writeFile(join(ch, 'hooks.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] } }));
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n[hooks.state."${join(ch, 'hooks.json')}:user_prompt_submit:0:0"]\ntrusted_hash = "sha256:d6f0ce2c65eca4ecf8adb360f7b397f3dbbbc056ef16dd12568b17cc581c519b"\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        try {
            const { sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const web = state.sessions.get(sessionId)!;
            web.user?.({ content: { text: 'BLOCK ME please' } }, 'blocked-1');
            await vi.waitFor(() => expect(web.messages).toContainEqual({ type: 'message', message: 'A prompt hook blocked a Codex turn: HAPI test hook: wait for reset.' }), { timeout: 15_000 });
            expect(web.consumed).not.toContain('blocked-1');
            expect(modelRequests).toHaveLength(0);
            web.user?.({ content: { text: 'HELLO AFTER BLOCK' } }, 'allowed-1');
            await vi.waitFor(() => expect(web.consumed).toContain('allowed-1'), { timeout: 15_000 });
            await vi.waitFor(() => expect(web.messages).toContainEqual(expect.objectContaining({ type: 'message', message: 'MOCK ANSWER' })), { timeout: 15_000 });
            expect(web.consumed).not.toContain('blocked-1');
        } finally {
            abort.abort(); await running.catch(() => {});
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
    it('seeds the generated fork title before binding child history', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-fork-summary-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        const http = createServer((request, response) => {
            if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
            request.resume();
            request.on('end', () => {
                const id = randomUUID();
                const events = [
                    { type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { id: `msg_${id}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'MOCK' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } }
                ];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        try {
            const { sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const source = state.sessions.get(sessionId)!;
            source.updateMetadata(metadata => ({ ...metadata, name: 'Source title' }));
            const result = record(await source.rpc.get(RPC_METHODS.ForkConversation)!({}));
            const child = state.sessions.get(String(result.sessionId))!;
            expect(result.sessionId).not.toBe(sessionId);
            expect(child.metadata.summary).toMatchObject({ text: 'Fork: Source title' });
            expect(child.metadata.name).toBeUndefined();
        } finally {
            abort.abort(); await running.catch(() => {});
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
    it('rejects a child ID before creating a HAPI binding or calling native resume', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-child-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        // Only the read-only ancestry reply is stubbed; startup/shutdown use
        // the installed native engine. No child is actually resumed.
        const originalRequest = CodexAppServerClient.prototype.request;
        const requests = vi.spyOn(CodexAppServerClient.prototype, 'request').mockImplementation(function<T>(this: CodexAppServerClient, method: string, params?: unknown): Promise<T> {
            if (method === 'thread/read' && record(params).threadId === 'child') {
                return Promise.resolve({ thread: { id: 'child', parentThreadId: 'parent' } } as T);
            }
            return originalRequest.call(this, method, params) as Promise<T>;
        });
        const ready = vi.fn();
        try {
            const { runSharedRuntime } = await import('./runtime');
            await expect(runSharedRuntime({ workingDirectory: home, resumeSessionId: 'child' }, ready))
                .rejects.toThrow('Cannot cold-resume a child agent independently');
            expect(ready).not.toHaveBeenCalled(); expect(state.sessions.size).toBe(0);
            expect(requests.mock.calls.some(([method]) => method === 'thread/resume')).toBe(false);
        } finally { requests.mockRestore(); await rm(home, { recursive: true, force: true }); }
    }, 30_000);
    it.each(['abort', 'failure'])('cleans up the native engine and partial roots on startup %s', async outcome => {
        const home = await mkdtemp('/tmp/hapi-shared-startup-'); state.home = home;
        const ch = join(home, 'codex'); await mkdir(ch);
        await writeFile(join(ch, 'config.toml'), 'model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n');
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        let entered!: () => void; let release!: () => void;
        const reached = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        state.beforeBootstrap = async () => { entered(); await gate; if (outcome === 'failure') throw new Error('bootstrap failure'); };
        const abort = new AbortController(); const ready = vi.fn();
        const { runSharedRuntime } = await import('./runtime');
        const running = runSharedRuntime({ workingDirectory: home }, ready, abort.signal);
        const result = outcome === 'failure' ? expect(running).rejects.toThrow('bootstrap failure') : expect(running).resolves.toBeUndefined();
        try {
            await Promise.race([reached, running]);
            if (outcome === 'abort') abort.abort();
            release(); await result;
            expect(ready).not.toHaveBeenCalled();
            const { readRuntimes } = await import('./registry');
            const records = await readRuntimes(); expect(records).toHaveLength(1);
            expect(isProcessAlive(records[0].serverPid!)).toBe(false);
            for (const session of state.sessions.values()) {
                expect(session.dead).toBe(true); expect(session.metadata.lifecycleState).not.toBe('archived');
            }
        } finally { release(); abort.abort(); await running.catch(() => {}); await rm(home, { recursive: true, force: true }); }
    }, 30_000);
    it('reports the bootstrap start marker to the runner although the hub view of the metadata lacks it', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-marker-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock"\n[model_providers.mock]\nname = "No model calls"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            // The runner adopts an untracked runner-started webhook only when the
            // marker proves the process generation (decideUntrackedRunnerWebhook),
            // so the webhook must not depend on the hub echoing the field back.
            expect(vi.mocked(notifyRunnerSessionStarted)).toHaveBeenCalledWith(sessionId,
                expect.objectContaining({ codexSessionId: runtime.sessions[sessionId].threadId, hostStartMarker: BOOTSTRAP_START_MARKER }));
        } finally { abort.abort(); await running.catch(() => {}); await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
    }, 30_000);
    it('binds empty roots, exchanges messages, isolates /new, and archives only the selected root', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-test-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        const modelRequests: unknown[] = [];
        const http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.on('end', () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                modelRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
                const id = randomUUID();
                const events = [{ type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'MOCK ANSWER' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home); vi.stubEnv('HAPI_SESSION_ID', 'parent-must-not-leak');
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        const clients: CodexAppServerClient[] = [];
        let roots: string[] = [];
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const connect = async () => { const client = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
                client.setServerRequestHandler(() => {}); clients.push(client); await initializeSharedClient(client); return client; };
            const first = await connect(); const second = await connect();
            const initial = runtime.sessions[sessionId].threadId; roots.push(initial);
            const resumed = record(await first.request('thread/resume', { threadId: initial }));
            await second.request('thread/resume', { threadId: initial });
            expect(record(resumed.thread).turns).toEqual([]); expect(modelRequests).toHaveLength(0);
            expect(state.sessions.size).toBe(1);
            const web = state.sessions.get(sessionId)!;
            expect(web.state.requests).toEqual({});
            expect(web.state.completedRequests?.['old-worker']?.status).toBe('canceled');
            web.user?.({ content: { text: 'HELLO FROM WEB' } }, 'web-1');
            await vi.waitFor(() => expect(web.consumed).toContain('web-1'), { timeout: 15_000 });
            await vi.waitFor(() => expect(web.messages).toContainEqual(expect.objectContaining({ type: 'message', message: 'MOCK ANSWER' })), { timeout: 15_000 });
            const newResponse = record(await first.request('thread/start', { cwd }));
            const next = String(record(newResponse.thread).id); roots.push(next);
            expect(next).not.toBe(initial); expect(state.sessions.size).toBe(2);
            const nextSession = [...state.sessions.values()].find(session => session.metadata.codexSessionId === next)!;
            expect(web.metadata.codexSessionId).toBe(initial);
            expect(process.env.HAPI_SESSION_ID).toBe('parent-must-not-leak');
            // A thread created through the gateway (native /new) is fresh: the
            // first turn must measure from the zero seed, not a null baseline.
            await first.request('turn/start', { threadId: next, input: [{ type: 'text', text: 'HELLO NEW THREAD', text_elements: [] }] });
            await vi.waitFor(() => expect(nextSession.messages).toContainEqual(expect.objectContaining({
                type: 'turn_duration', generationMs: expect.any(Number), generationOutputTokens: 3
            })), { timeout: 15_000 });
            await first.request('thread/archive', { threadId: next }); roots = [initial];
            await vi.waitFor(() => expect(nextSession.dead).toBe(true)); expect(web.dead).toBe(false);
            await second.request('turn/start', { threadId: initial, model: 'second-mock', input: [{ type: 'text', text: 'HELLO FROM TERMINAL', text_elements: [] }], clientUserMessageId: 'native-1' });
            await vi.waitFor(() => expect(web.messages).toContainEqual({ user: 'HELLO FROM TERMINAL' }), { timeout: 15_000 });
            await vi.waitFor(() => {
                const usageModels = web.messages.map(record).filter(body => body.type === 'token_count').map(body => body.model);
                expect(usageModels).toContain('mock-model');
                expect(usageModels).toContain('second-mock');
            }, { timeout: 15_000 });
            await first.disconnect(); expect(web.dead).toBe(false);
            await second.request('thread/archive', { threadId: initial }); roots = [];
            await running;
        } finally {
            for (const threadId of roots) {
                await clients.at(-1)?.request('thread/archive', { threadId }).catch(() => {});
            }
            abort.abort(); await running.catch(() => {});
            await Promise.all(clients.map(client => client.disconnect()));
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
    it('seeds a gateway-created thread before session-ready releases queued input', async () => {
        const home = await mkdtemp('/tmp/hapi-shared-gateway-seed-'); state.home = home;
        const ch = join(home, 'codex'); const cwd = join(home, 'work'); await mkdir(ch); await mkdir(cwd);
        const modelRequests: unknown[] = [];
        const http = createServer((request, response) => {
            const chunks: Buffer[] = [];
            request.on('data', chunk => chunks.push(Buffer.from(chunk)));
            request.on('end', () => {
                if (!request.url?.endsWith('/responses')) { response.writeHead(404).end(); return; }
                modelRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
                const id = randomUUID();
                const events = [{ type: 'response.created', response: { id } },
                    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', id: `msg_${id}`, content: [{ type: 'output_text', text: 'MOCK ANSWER' }] } },
                    { type: 'response.completed', response: { id, usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } } }];
                response.writeHead(200, { 'Content-Type': 'text/event-stream' });
                response.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
            });
        });
        await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
        const port = (http.address() as { port: number }).port;
        await writeFile(join(ch, 'config.toml'), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\ncheck_for_update_on_startup = false\n[model_providers.mock_provider]\nname = "Isolated mock"\nbase_url = "http://127.0.0.1:${port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nsupports_websockets = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[analytics]\nenabled = false\n[feedback]\nenabled = false\n[projects."${cwd}"]\ntrust_level = "trusted"\n`);
        vi.stubEnv('CODEX_HOME', ch); vi.stubEnv('HOME', home);
        const { runSharedRuntime } = await import('./runtime');
        let ready!: (value: import('./runtime').RuntimeReady) => void;
        const readiness = new Promise<import('./runtime').RuntimeReady>(resolve => { ready = resolve; });
        const abort = new AbortController();
        const running = runSharedRuntime({ workingDirectory: cwd }, ready, abort.signal);
        const clients: CodexAppServerClient[] = [];
        // Hold the runner notification for the gateway-created session: the
        // zero seed used to wait behind it while session-ready had already
        // released input, and a later seed cannot repair that first turn.
        let releaseRunner!: () => void;
        const runnerGate = new Promise<void>(resolve => { releaseRunner = resolve; });
        let released = false;
        const release = () => { if (!released) { released = true; releaseRunner(); } };
        const originalReady = MockSession.prototype.emitSessionReady;
        try {
            const { runtime, sessionId } = await Promise.race([readiness, running.then(() => { throw new Error('Runtime stopped before ready'); })]);
            const firstWeb = state.sessions.get(sessionId)!;
            vi.mocked(notifyRunnerSessionStarted).mockImplementation(async (id: string) => {
                if (id !== sessionId) await runnerGate;
                return {};
            });
            // The hub releases a queued prompt the moment session-ready fires.
            MockSession.prototype.emitSessionReady = function (this: MockSession) {
                this.user?.({ content: { text: 'QUEUED AT READY' } }, 'queued-at-ready');
                originalReady.call(this);
            };
            const first = new CodexAppServerClient({ endpoint: runtime.endpoint, token: runtime.token });
            clients.push(first); first.setServerRequestHandler(() => {}); await initializeSharedClient(first);
            const started = first.request('thread/start', { cwd });
            const nextSession = await vi.waitFor(() => {
                const session = [...state.sessions.values()].find(candidate => candidate !== firstWeb);
                expect(session, 'gateway session created').toBeDefined();
                return session!;
            }, { timeout: 15_000 });
            // The queued turn runs to completion while the runner notification
            // is still gated: its first turn must already measure from the
            // zero seed.
            await vi.waitFor(() => expect(nextSession.messages).toContainEqual(expect.objectContaining({
                type: 'turn_duration', generationMs: expect.any(Number), generationOutputTokens: 3
            })), { timeout: 15_000 });
            expect(JSON.stringify(modelRequests)).toContain('QUEUED AT READY');
            release();
            await started;
        } finally {
            MockSession.prototype.emitSessionReady = originalReady;
            release();
            vi.mocked(notifyRunnerSessionStarted).mockImplementation(async () => ({}));
            abort.abort(); await running.catch(() => {});
            await Promise.all(clients.map(client => client.disconnect()));
            await new Promise<void>(resolve => http.close(() => resolve()));
            await rm(home, { recursive: true, force: true, maxRetries: 3 });
        }
    }, 60_000);
});
