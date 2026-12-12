import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { startHappyServer, type HapiMcpToolAuthorizer } from '@/claude/utils/startHappyServer';
import * as prAwareness from '@/api/fetchGithubPrAwareness';
import * as peerMessages from '@/modules/pingPeer/pingPeer';
import * as peerSpawn from '@/modules/spawnPeer/spawnPeer';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentMessage, FormElicitationRequest, FormElicitationResponse, PermissionRequest, PromptContent } from '@/agent/types';
import { formatAcpImageEchoToken, AcpSdkBackend } from '@/agent/backends/acp';
import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport';
import agySteeredTurn from '@/agent/backends/acp/__fixtures__/agy-steered-turn.json';
import { probeAgySignIn } from '@/modules/common/agyModels';
import { AgySession } from './session';
import * as agyNativeTitle from './agyNativeTitle';
import * as reactiveWakeup from './agyReactiveWakeup';
import { RemoteLauncherBase, type RemoteLauncherTerminalHandlers } from '@/modules/common/remote/RemoteLauncherBase';
import type { AgyMode } from './types';
import {
    AgyAcpRemoteLauncher,
    AgyAcpStartError,
    addAgyUsage,
    agyAcpModeForPermission,
    agyRoundSummary,
    resolveAgyAcpModelId,
    resolveAgyHapiMcpAutoApproval
} from './agyAcpRemoteLauncher';
import { generationTimeMs } from '@/agent/generationClock';
import { cleanupUploadDir, registerUploadHandlers } from '@/modules/common/handlers/uploads';

const mcpBridgeHarness = vi.hoisted(() => ({
    calls: [] as Array<{ client: unknown; options: unknown }>,
    stop: vi.fn(),
    mcpServers: {
        hapi: {
            command: 'hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:0/mcp'],
            env: { HAPI_HTTP_MCP_TOKEN: 'test-bridge' }
        }
    }
}));

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: vi.fn(async (client: unknown, options: unknown) => {
        mcpBridgeHarness.calls.push({ client, options });
        return {
            server: {
                url: 'http://127.0.0.1:0/mcp',
                stop: mcpBridgeHarness.stop
            },
            mcpServers: mcpBridgeHarness.mcpServers
        };
    })
}));

vi.mock('node:child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:child_process')>();
    return { ...actual, spawn: vi.fn(actual.spawn) };
});

vi.mock('@/modules/common/agyModels', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/modules/common/agyModels')>();
    return { ...actual, probeAgySignIn: vi.fn(actual.probeAgySignIn) };
});

vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: () => null }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

type PromptScript = (onUpdate: (message: AgentMessage) => void) => Promise<void>;

class FakeAgyBackend {
    readonly calls: string[] = [];
    readonly prompts: PromptContent[][] = [];
    readonly setModeCalls: string[] = [];
    readonly setModelCalls: string[] = [];
    readonly resumeCalls: string[] = [];
    readonly newSessionConfigs: Array<{ cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> }> = [];
    readonly resumeSessionConfigs: Array<{ sessionId: string; cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> }> = [];
    readonly cancelCalls: string[] = [];
    currentModelId = 'gemini-4-argon-medium';
    resumeError: Error | null = null;
    setModelError: Error | null = null;
    promptScripts: PromptScript[] = [];
    disconnected = false;
    supportsSystemPromptAppend = false;
    supportsImages = false;

    initializeGate: Promise<void> | null = null;
    async initialize(): Promise<void> {
        this.calls.push('initialize');
        if (this.initializeGate) await this.initializeGate;
    }
    alive = true;
    isTransportAlive(): boolean {
        return this.alive;
    }
    getAgentVersion(): string | null {
        return null;
    }
    idleMessageHandler: ((message: AgentMessage) => void) | null = null;
    installIdleMessageHandler(handler: (message: AgentMessage) => void): void {
        this.idleMessageHandler = handler;
    }
    hasMessageHandler(): boolean {
        return this.idleMessageHandler !== null;
    }
    async flushPendingMessageBuffers(): Promise<void> {}
    supportsSessionResume(): boolean {
        return true;
    }
    supportsAntigravitySystemPromptAppend(): boolean {
        return this.supportsSystemPromptAppend;
    }
    supportsImagePrompts(): boolean {
        return this.supportsImages;
    }
    newSessionError: Error | null = null;
    newSessionGate: ((signal?: AbortSignal) => Promise<void>) | null = null;
    newSessionSignal: AbortSignal | undefined = undefined;
    async newSession(
        config: { cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> },
        options?: { signal?: AbortSignal }
    ): Promise<string> {
        this.calls.push('newSession');
        this.newSessionConfigs.push(config);
        this.newSessionSignal = options?.signal;
        if (this.newSessionGate) await this.newSessionGate(options?.signal);
        if (this.newSessionError) throw this.newSessionError;
        return 'agy-conv-new';
    }
    resumeSessionGate: ((signal?: AbortSignal) => Promise<void>) | null = null;
    resumeSessionSignal: AbortSignal | undefined = undefined;
    async resumeSession(
        config: { sessionId: string; cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> },
        options?: { signal?: AbortSignal }
    ): Promise<string> {
        this.resumeCalls.push(config.sessionId);
        this.resumeSessionConfigs.push(config);
        this.resumeSessionSignal = options?.signal;
        if (this.resumeSessionGate) await this.resumeSessionGate(options?.signal);
        if (this.resumeError) throw this.resumeError;
        return config.sessionId;
    }
    getSessionModelsMetadata() {
        return { availableModels: [], currentModelId: this.currentModelId };
    }
    async setMode(_sessionId: string, modeId: string): Promise<void> {
        this.setModeCalls.push(modeId);
    }
    setModelGate: Promise<void> | null = null;
    async setModel(_sessionId: string, modelId: string): Promise<void> {
        if (this.setModelGate) await this.setModelGate;
        if (this.setModelError) throw this.setModelError;
        this.setModelCalls.push(modelId);
    }
    promptInFlight = false;
    // Like AcpSdkBackend: prompt() waits for the previous turn's output before
    // it sends, and drains late output after the answer while still counting
    // as an open request (a steer is accepted then).
    preSendDelayMs = 0;
    ignoreShouldSend = false;
    postResponseDrainMs = 0;
    postResponseGate: Promise<void> | null = null;
    private draining = false;
    private openSteers = 0;
    isPromptRequestInFlight(): boolean {
        return this.promptInFlight;
    }
    get processingMessage(): boolean {
        return this.promptInFlight || this.draining || this.openSteers > 0;
    }
    async prompt(
        _sessionId: string,
        content: PromptContent[],
        onUpdate: (message: AgentMessage) => void,
        options?: {
            shouldSend?: () => boolean
            timing?: { onSent?: () => void; onAnswered?: () => void }
        }
    ): Promise<boolean> {
        const timing = options?.timing;
        if (this.preSendDelayMs) await new Promise((resolve) => setTimeout(resolve, this.preSendDelayMs));
        if (!this.ignoreShouldSend && options?.shouldSend && !options.shouldSend()) return false;
        if (this.disconnected) {
            const error = new Error('ACP transport closed');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            throw error;
        }
        this.prompts.push(content);
        this.promptInFlight = true;
        timing?.onSent?.();
        try {
            const script = this.promptScripts.shift();
            if (script) {
                await script(onUpdate);
            } else {
                onUpdate({ type: 'text', text: 'answer' });
                onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
            }
        } finally {
            this.promptInFlight = false;
            timing?.onAnswered?.();
        }
        if (this.postResponseGate || this.postResponseDrainMs) {
            this.draining = true;
            await (this.postResponseGate ?? new Promise((resolve) => setTimeout(resolve, this.postResponseDrainMs)));
            this.draining = false;
        }
        return true;
    }
    async cancelPrompt(sessionId: string): Promise<void> {
        this.cancelCalls.push(sessionId);
        this.onCancel?.();
    }
    onCancel: (() => void) | null = null;
    readonly steerPrompts: PromptContent[][] = [];
    steerDispatchError: Error | null = null;
    steerStartError: Error | null = null;
    steerCompletions: Array<{
        resolve: (stopReason: string | null) => void;
        reject: (error: unknown) => void;
        // agy answered, but HAPI is still draining late output.
        answer: () => void;
        onUsage?: (usage: Extract<AgentMessage, { type: 'usage' }>) => void;
    }> = [];
    abortSoftSteersCalls = 0;
    beginSoftSteerPrompt(
        _sessionId: string,
        content: PromptContent[],
        options?: { onUsage?: (usage: Extract<AgentMessage, { type: 'usage' }>) => void }
    ) {
        if (this.steerStartError) throw this.steerStartError;
        if (!this.processingMessage) throw new Error('No active ACP prompt to soft-steer into');
        this.steerPrompts.push(content);
        this.openSteers += 1;
        let resolve!: (stopReason: string | null) => void;
        let reject!: (error: unknown) => void;
        const completed = new Promise<string | null>((res, rej) => { resolve = res; reject = rej; });
        void completed.then(() => { this.openSteers -= 1; }, () => { this.openSteers -= 1; });
        let answer!: () => void;
        const answered = new Promise<void>((res) => { answer = res; });
        void completed.then(answer, answer);
        this.steerCompletions.push({ resolve, reject, answer, onUsage: options?.onUsage });
        const dispatched = this.steerDispatchError ? Promise.reject(this.steerDispatchError) : Promise.resolve();
        void dispatched.catch(() => {});
        return { dispatched, answered, completed };
    }
    abortSoftSteers(): void {
        this.abortSoftSteersCalls += 1;
    }
    sessionInfoUpdateListener: ((update: { title?: string }) => void) | null = null;
    async refreshSessionInfo(): Promise<void> {}
    setSessionInfoUpdateListener(listener: ((update: { title?: string }) => void) | null): void {
        this.sessionInfoUpdateListener = listener;
    }
    availableCommands: Array<{ name: string; description?: string }> = [];
    availableCommandsListener: ((sessionId: string | null, commands: Array<{ name: string; description?: string }>) => void) | null = null;
    getAvailableCommands(): Array<{ name: string; description?: string }> {
        return this.availableCommands;
    }
    setAvailableCommandsUpdateListener(
        listener: ((sessionId: string | null, commands: Array<{ name: string; description?: string }>) => void) | null
    ): void {
        this.availableCommandsListener = listener;
    }
    echo: ((text: string) => void) | null = null;
    setUserMessageChunkListener(listener: ((text: string) => void) | null): void {
        this.echo = listener;
    }
    onStderrError(): void {}
    formElicitationHandler: ((request: FormElicitationRequest) => Promise<FormElicitationResponse>) | null = null;
    onFormElicitation(handler: (request: FormElicitationRequest) => Promise<FormElicitationResponse>): void {
        this.formElicitationHandler = handler;
    }
    /** agy's `elicitation/create`, as the ACP backend hands it to the handler. */
    elicit(params: { sessionId: string; toolCallId?: string; message: string; requestedSchema: unknown }): Promise<FormElicitationResponse> {
        const { sessionId, toolCallId, message, requestedSchema } = params;
        return this.formElicitationHandler!({ sessionId, ...(toolCallId ? { toolCallId } : {}), message, requestedSchema });
    }
    permissionHandler: ((request: PermissionRequest) => void) | null = null;
    readonly permissionResponses: unknown[] = [];
    onPermissionRequest(handler: (request: PermissionRequest) => void): void {
        this.permissionHandler = handler;
    }
    async respondToPermission(_sessionId: string, _request: PermissionRequest, response: unknown): Promise<void> {
        this.permissionResponses.push(response);
    }
    onDisconnect: (() => void) | null = null;
    disconnectGate: Promise<void> | null = null;
    disconnectError: Error | null = null;
    readonly disconnectOptions: Array<{ waitForTransport?: boolean } | undefined> = [];
    async disconnect(options?: { waitForTransport?: boolean }): Promise<void> {
        this.disconnectOptions.push(options);
        this.disconnected = true;
        this.onDisconnect?.();
        if (this.disconnectGate) await this.disconnectGate;
        if (this.disconnectError) throw this.disconnectError;
    }
}

const REVIEW: AgyMode = { permissionMode: 'request-review' };

function makeClient() {
    const handlers = new Map<string, (payload?: unknown) => Promise<unknown>>();
    return {
        sessionId: 'hapi-session',
        rpcHandlerManager: {
            handlers,
            registerHandler: vi.fn((method: string, handler: (payload?: unknown) => Promise<unknown>) => {
                handlers.set(method, handler);
            }),
            unregisterHandler: vi.fn()
        },
        updateMetadata: vi.fn(),
        updateAgentState: vi.fn(),
        sendSessionEvent: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendClaudeSessionMessage: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        emitSteerIndeterminate: vi.fn(),
        setSteerDeliveryState: vi.fn(async () => true),
        getMetadata: vi.fn(() => null),
        keepAlive: vi.fn(),
        emitSessionReady: vi.fn()
    };
}

function makeSession(sessionId: string | null = null) {
    const queue = new MessageQueue2<AgyMode>((mode) => hashObject(mode));
    const client = makeClient();
    const session = new AgySession({
        api: {} as never,
        client: client as unknown as ApiSessionClient,
        path: '/tmp/agy-project',
        logPath: '/tmp/agy.log',
        sessionId,
        messageQueue: queue,
        onModeChange: vi.fn(),
        mode: 'remote',
        startedBy: 'runner',
        permissionMode: 'request-review'
    });
    return { session, queue, client };
}

function launch(
    session: AgySession,
    backends: FakeAgyBackend[],
    opts: {
        cancelHardStopMs?: number;
        killSettleMs?: number;
        brainDir?: string;
        reactivePollMs?: number;
        reactiveSettleMs?: number;
        reactiveToolParkMs?: number;
        buildMcpBridge?: NonNullable<ConstructorParameters<typeof AgyAcpRemoteLauncher>[1]>['buildMcpBridge'];
    } = {}
) {
    const created: FakeAgyBackend[] = [];
    const launcher = new AgyAcpRemoteLauncher(session, {
        steerCancelGraceMs: 50,
        cancelHardStopMs: opts.cancelHardStopMs ?? 2_000,
        killSettleMs: opts.killSettleMs,
        brainDir: opts.brainDir,
        reactivePollMs: opts.reactivePollMs,
        reactiveSettleMs: opts.reactiveSettleMs,
        reactiveToolParkMs: opts.reactiveToolParkMs,
        buildMcpBridge: opts.buildMcpBridge,
        createBackend: () => {
            const backend = backends.shift() ?? new FakeAgyBackend();
            created.push(backend);
            return backend as unknown as AcpSdkBackend;
        }
    });
    return { run: launcher.launch(), created, launcher };
}

function steeringStates(client: ReturnType<typeof makeClient>): boolean[] {
    return client.updateAgentState.mock.calls
        .map(([update]) => (update as (state: object) => { steeringActive?: boolean })({}))
        .filter((state) => 'steeringActive' in state)
        .map((state) => state.steeringActive === true);
}

function agentState(client: ReturnType<typeof makeClient>): { requests?: Record<string, unknown> } {
    return client.updateAgentState.mock.calls
        .reduce((state, [update]) => (update as (s: object) => object)(state), {} as object);
}

function metadataOf(client: ReturnType<typeof makeClient>): { hapiMcpUrl?: string } {
    return client.updateMetadata.mock.calls
        .reduce((metadata, [update]) => (update as (m: object) => object)(metadata), {} as object) as { hapiMcpUrl?: string };
}

function sessionEvents(client: ReturnType<typeof makeClient>): unknown[] {
    return client.sendSessionEvent.mock.calls.map(([event]) => event);
}

function roundSummaries(client: ReturnType<typeof makeClient>): Array<Record<string, unknown> & { agy_usage: Record<string, number> }> {
    return client.sendAgentMessage.mock.calls
        .map(([message]) => message as { type: string; summary: Record<string, unknown> & { agy_usage: Record<string, number> } })
        .filter((message) => message.type === 'round-summary')
        .map((message) => message.summary);
}

describe('AgyAcpRemoteLauncher', () => {
    beforeEach(() => {
        vi.mocked(probeAgySignIn).mockReset().mockResolvedValue('inconclusive');
        process.stdin.isTTY = false;
        process.stdout.isTTY = false;
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it('opens a new conversation, sends text prompts, and reports ready', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        queue.push('hello', REVIEW, 'local-1');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.calls).toEqual(['initialize', 'newSession']);
        expect(session.sessionId).toBe('agy-conv-new');
        const metadata = client.updateMetadata.mock.calls
            .reduce((current, [update]) => (update as (m: object) => object)(current), {});
        expect(metadata).toMatchObject({ agySessionId: 'agy-conv-new', agyProtocol: 'acp', summary: { text: 'hello' } });
        expect(backend.prompts).toEqual([[{ type: 'text', text: 'hello' }]]);
        expect(client.sendAgentMessage).toHaveBeenCalledWith({ type: 'message', message: 'answer' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1']);
        expect(sessionEvents(client)).toContainEqual({ type: 'ready' });
        expect(backend.disconnected).toBe(true);
    });

    it.each([['http://127.0.0.1:0/mcp', undefined], ['http://newer/', 'http://newer/']])(
        'cleans up its MCP URL on startup failure without removing a replacement',
        async (storedUrl, expectedUrl) => {
            const { session, queue, client } = makeSession();
            const backend = new FakeAgyBackend();
            client.updateMetadata((metadata: object) => ({ ...metadata, hapiMcpUrl: storedUrl }));
            backend.initialize = async () => { throw new Error('startup failed'); };
            await expect(launch(session, [backend]).run).rejects.toThrow('startup failed');
            const metadata = client.updateMetadata.mock.calls
                .reduce((current, [update]) => (update as (m: object) => object)(current), {}) as { hapiMcpUrl?: string };
            expect(metadata.hapiMcpUrl).toBe(expectedUrl);
            expect(mcpBridgeHarness.stop).toHaveBeenCalledOnce();
            queue.close();
        }
    );

    it('acknowledges a prompt as soon as session/prompt is sent even without a user_message_chunk echo', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let finishPrompt!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            // Simulate agy 1.5.11 slow TTFB: no user_message_chunk echo and no output yet.
            await new Promise<void>((resolve) => { finishPrompt = resolve; });
            onUpdate({ type: 'text', text: 'answer' });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'local-1');
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1']);

        finishPrompt();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
    });

    it('tells the user why agy could not start', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.initialize = async () => { throw new Error('unknown command "acp"'); };
        queue.push('hello', REVIEW, 'a');

        await expect(launch(session, [backend]).run).rejects.toThrow('requires Antigravity CLI 1.5.0 or newer');

        expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: 'Failed to start agy acp (requires Antigravity CLI 1.5.0 or newer): unknown command "acp"'
        });
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        queue.close();
    });

    it('keeps the queued message and retries agy acp when the user sends the next one after a sign-in failure', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const signedIn = new FakeAgyBackend();
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, signedIn]);

        // The user learns why agy did not start.
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: expect.stringContaining('not signed in')
        }));
        // The message waits for the sign-in: the hub row is not consumed.
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();

        // The next user message retries agy acp.
        queue.push('second', REVIEW, 'local-2');
        await vi.waitFor(() => expect(signedIn.prompts).toHaveLength(1));

        // Both messages reach agy, and only then are they consumed.
        expect(signedIn.prompts[0]).toEqual([{ type: 'text', text: 'first\nsecond' }]);
        await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1', 'local-2']));
        queue.close();
        // The launcher stays alive: a sign-in failure never ends the session,
        // so no other transport takes over.
        await expect(run).resolves.toBe('exit');
    });

    it.each(['signed-out', 'signed-in', 'signed-in-during-recovery', 'timeout', 'kill', 'auth-timeout'] as const)(
        'uses the live agy models probe after SDK startup failure (%s)',
        async (scenario) => {
            const { session, queue, client } = makeSession();
            const signedIn = new FakeAgyBackend();
            if (scenario === 'signed-in') signedIn.newSessionError = new Error('Internal error');
            const actualModels = await vi.importActual<typeof import('@/modules/common/agyModels')>('@/modules/common/agyModels');
            vi.mocked(probeAgySignIn).mockImplementation(actualModels.probeAgySignIn);
            const { spawn: realSpawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
            const modelChild = Object.assign(new EventEmitter(), {
                stdout: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
                stderr: Object.assign(new EventEmitter(), { destroy: vi.fn() }),
                kill: vi.fn(() => true),
                unref: vi.fn()
            });
            const hangs = scenario === 'kill' || scenario === 'auth-timeout';
            let realModelChild: ChildProcess | undefined;
            let modelReady = false;
            const modelCalls: string[][] = [];
            vi.mocked(spawn).mockImplementation(((command: string, args: string[], options: object) => {
                if (Array.isArray(args) && args.includes('models')) {
                    modelCalls.push(args);
                    if (!hangs) return modelChild;
                    const child = realSpawn(process.execPath, ['-e', `
                        process.on('SIGTERM', () => {});
                        process.stderr.write(process.argv[1]);
                        setInterval(() => {}, 1000);
                    `, scenario === 'auth-timeout' ? 'Please sign in to view available models\n' : 'probe ready\n'], options);
                    realModelChild = child;
                    child.stderr?.once('data', () => { modelReady = true; });
                    return child;
                }
                return realSpawn(command, args, options);
            }) as typeof spawn);

            const childScript = `
                require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
                    const request = JSON.parse(line);
                    const reply = (response, done) => process.stdout.write(JSON.stringify({
                        jsonrpc: '2.0', id: request.id, ...response
                    }) + '\\n', done);
                    if (request.method === 'initialize') reply({ result: { protocolVersion: 1 } });
                    if (request.method === 'session/new') {
                        reply({ error: { code: -32603, message: process.argv[1] } }, () => process.exit(1));
                    }
                });
            `;
            const firstBackend = new AcpSdkBackend({
                command: process.execPath,
                args: ['-e', childScript, scenario === 'signed-out' || scenario === 'signed-in-during-recovery'
                    ? 'Authentication required'
                    : 'Internal error'],
                toolCallLifetimeStore: null
            });
            const createBackend = vi.fn().mockReturnValueOnce(firstBackend).mockReturnValueOnce(signedIn);
            queue.push('first', REVIEW, 'local-1');
            // Keep the real SDK retry loop and parser, but let fake time drive the
            // probe timeout once models spawn. No 15-second wall-clock sleep.
            const startProbe = actualModels.probeAgySignIn;
            if (scenario === 'timeout' || scenario === 'auth-timeout') {
                vi.mocked(probeAgySignIn).mockImplementation((signal) => {
                    vi.useFakeTimers();
                    return startProbe(signal);
                });
            }
            const launcher = new AgyAcpRemoteLauncher(session, { createBackend });
            const run = launcher.launch();
            const outcome = run.catch((error: unknown) => error);
            try {
                await vi.waitFor(() => expect(modelCalls).toEqual([['--output-format=json', 'models']]), {
                    timeout: 6_000
                });
                expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);
                expect(client.emitMessagesConsumed).not.toHaveBeenCalled();

                if (hangs) {
                    await vi.waitFor(() => expect(modelReady).toBe(true));
                }
                if (scenario === 'auth-timeout') {
                    await vi.advanceTimersByTimeAsync(15_000);
                    vi.useRealTimers();
                    await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                        type: 'error',
                        message: expect.stringContaining('not signed in')
                    }));
                    expect(createBackend).toHaveBeenCalledTimes(1);
                    expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
                    await vi.waitFor(() => expect(realModelChild?.exitCode ?? realModelChild?.signalCode ?? null).not.toBeNull());
                } else if (scenario === 'signed-out') {
                    // This send takes place before the probe decides to wait.
                    queue.push('second', REVIEW, 'local-2');
                    expect(createBackend).toHaveBeenCalledTimes(1);
                    modelChild.stderr.emit('data', Buffer.from('Authentication required'));
                    modelChild.emit('close', 1);
                    await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                        type: 'error',
                        message: expect.stringContaining('not signed in')
                    }));
                    await vi.waitFor(() => expect(signedIn.prompts).toEqual([
                        [{ type: 'text', text: 'first\nsecond' }]
                    ]));
                    await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1', 'local-2']));
                    queue.close();
                    await expect(run).resolves.toBe('exit');
                } else if (scenario === 'signed-in-during-recovery') {
                    // The user signs in and sends a message before the probe
                    // samples agy, so the probe finds a signed-in account.
                    queue.push('second', REVIEW, 'local-2');
                    modelChild.stdout.emit('data', Buffer.from('gemini-3.5-flash-medium'));
                    modelChild.emit('close', 0);
                    await vi.waitFor(() => expect(signedIn.prompts).toEqual([
                        [{ type: 'text', text: 'first\nsecond' }]
                    ]));
                    await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1', 'local-2']));
                    expect(createBackend).toHaveBeenCalledTimes(2);
                    expect(modelCalls).toHaveLength(1);
                    expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);
                    queue.close();
                    await expect(run).resolves.toBe('exit');
                } else if (scenario === 'kill') {
                    const started = performance.now();
                    await session.kill();
                    await expect(run).resolves.toBe('exit');
                    expect(performance.now() - started).toBeLessThan(1_000);
                    expect(realModelChild?.stdout?.destroyed).toBe(true);
                    expect(realModelChild?.stderr?.destroyed).toBe(true);
                    await vi.waitFor(() => expect(realModelChild?.exitCode ?? realModelChild?.signalCode ?? null).not.toBeNull(), {
                        timeout: 3_000
                    });
                    if (process.platform !== 'win32') expect(realModelChild?.signalCode).toBe('SIGKILL');
                    expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);
                    expect(createBackend).toHaveBeenCalledTimes(1);
                } else {
                    if (scenario === 'timeout') {
                        await vi.advanceTimersByTimeAsync(15_000);
                        vi.useRealTimers();
                        expect(modelChild.stdout.destroy).toHaveBeenCalledOnce();
                        expect(modelChild.stderr.destroy).toHaveBeenCalledOnce();
                        expect(modelChild.unref).toHaveBeenCalledOnce();
                    } else {
                        modelChild.stdout.emit('data', Buffer.from('gemini-3.5-flash-medium'));
                        modelChild.emit('close', 0);
                        // Signed in: one fresh agy acp start, which fails as well
                        // and asks agy again before the fallback.
                        await vi.waitFor(() => expect(modelCalls).toHaveLength(2));
                        expect(createBackend).toHaveBeenCalledTimes(2);
                        expect(signedIn.calls).toEqual(['initialize', 'newSession']);
                        modelChild.stdout.emit('data', Buffer.from('gemini-3.5-flash-medium'));
                        modelChild.emit('close', 0);
                        expect(modelChild.kill).not.toHaveBeenCalled();
                    }
                    await expect(outcome).resolves.toBeInstanceOf(AgyAcpStartError);
                    expect(sessionEvents(client)).toContainEqual({
                        type: 'error',
                        message: expect.stringContaining('Failed to start agy acp')
                    });
                    expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
                }
            } finally {
                vi.useRealTimers();
                await session.kill();
                realModelChild?.kill('SIGKILL');
                queue.close();
                vi.mocked(spawn).mockImplementation(realSpawn);
            }
        },
        12_000
    );

    it('retries agy acp when a message arrives while the failed sign-in backend is still disconnecting', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        let finishDisconnect!: () => void;
        signedOut.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        const signedIn = new FakeAgyBackend();
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, signedIn]);
        try {
            // Wait until the initial sign-in failure is awaiting retireBackend/disconnect.
            await vi.waitFor(() => expect(signedOut.disconnected).toBe(true));

            // User signs in and sends the next message before disconnect finishes.
            queue.push('second', REVIEW, 'local-2');
            finishDisconnect();

            // The arrival during cleanup must trigger the retry without another send.
            await vi.waitFor(() => expect(signedIn.prompts).toHaveLength(1));
            expect(signedIn.prompts[0]).toEqual([{ type: 'text', text: 'first\nsecond' }]);
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1', 'local-2']));
            queue.close();
            await expect(run).resolves.toBe('exit');
        } finally {
            void run.catch(() => {});
            finishDisconnect?.();
            queue.close();
        }
    });

    it('ends the wait without retrying on terminal exit even if a message arrived during sign-in cleanup', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        let finishDisconnect!: () => void;
        signedOut.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        const unusedNext = new FakeAgyBackend();
        queue.push('first', REVIEW, 'local-1');

        let terminalHandlers!: RemoteLauncherTerminalHandlers;
        const setupSpy = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: RemoteLauncherTerminalHandlers) => void;
        }, 'setupTerminal').mockImplementation((handlers) => {
            terminalHandlers = handlers;
        });

        let run: Promise<'switch' | 'exit'> | undefined;
        try {
            ({ run } = launch(session, [signedOut, unusedNext]));
            await vi.waitFor(() => expect(signedOut.disconnected).toBe(true));

            queue.push('second', REVIEW, 'local-2');
            const exiting = terminalHandlers.onExit();
            finishDisconnect();
            await exiting;

            await expect(run).resolves.toBe('exit');
            expect(unusedNext.calls).toEqual([]);
            const errorMessages = sessionEvents(client).flatMap((event) => {
                const item = event as { type: string; message?: string };
                return item.type === 'error' && typeof item.message === 'string' ? [item.message] : [];
            });
            expect(errorMessages.filter((message) => message.includes('Failed to start agy acp'))).toHaveLength(0);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        } finally {
            void run?.catch(() => {});
            finishDisconnect?.();
            setupSpy.mockRestore();
            queue.close();
        }
    });

    it('lets the user cancel a message that waits for the agy sign-in', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const signedIn = new FakeAgyBackend();
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, signedIn]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: expect.stringContaining('not signed in')
        }));

        // The waiting message is still an ordinary queued row.
        expect(queue.cancelByLocalId('local-1')).toBe(true);

        queue.push('second', REVIEW, 'local-2');
        await vi.waitFor(() => expect(signedIn.prompts).toHaveLength(1));
        // The cancelled text never reaches agy.
        expect(signedIn.prompts[0]).toEqual([{ type: 'text', text: 'second' }]);
        await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-2']));
        queue.close();
        await expect(run).resolves.toBe('exit');
    });

    it('does not report a start failure or fall back when the session is killed while agy acp retries after a sign-in failure', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const retrying = new FakeAgyBackend();
        let failStart!: (error: Error) => void;
        retrying.initializeGate = new Promise((_resolve, reject) => { failStart = reject; });
        retrying.onDisconnect = () => failStart(new Error('ACP transport closed'));
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, retrying]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: expect.stringContaining('not signed in')
        }));
        queue.push('second', REVIEW, 'local-2');
        await vi.waitFor(() => expect(retrying.calls).toEqual(['initialize']));

        await session.kill();

        await expect(run).resolves.toBe('exit');
        expect(retrying.disconnectOptions).toEqual([{ waitForTransport: true, requireProcessExit: true }]);
        const errorMessages = sessionEvents(client).flatMap((event) => {
            const item = event as { type: string; message?: string };
            return item.type === 'error' && typeof item.message === 'string' ? [item.message] : [];
        });
        expect(errorMessages.filter((message) => message.includes('Failed to start agy acp'))).toHaveLength(0);
        expect(errorMessages.filter((message) => message.includes('not signed in'))).toHaveLength(1);
        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        queue.close();
    });

    it('cancels the pending retry and exits promptly on terminal exit while sign-in retry initialization is blocked', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const retrying = new FakeAgyBackend();
        let failStart!: (error: Error) => void;
        retrying.initializeGate = new Promise((_resolve, reject) => { failStart = reject; });
        retrying.onDisconnect = () => failStart(new Error('ACP transport closed'));
        queue.push('first', REVIEW, 'local-1');

        let terminalHandlers!: RemoteLauncherTerminalHandlers;
        const setupSpy = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: RemoteLauncherTerminalHandlers) => void;
        }, 'setupTerminal').mockImplementation((handlers) => {
            terminalHandlers = handlers;
        });

        let run: Promise<'switch' | 'exit'> | undefined;
        try {
            ({ run } = launch(session, [signedOut, retrying]));
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                type: 'error',
                message: expect.stringContaining('not signed in')
            }));
            queue.push('second', REVIEW, 'local-2');
            await vi.waitFor(() => expect(retrying.calls).toEqual(['initialize']));

            await terminalHandlers.onExit();

            expect(retrying.disconnected).toBe(true);
            expect(retrying.disconnectOptions).toEqual([{ waitForTransport: true, requireProcessExit: true }]);
            await expect(run).resolves.toBe('exit');
            const errorMessages = sessionEvents(client).flatMap((event) => {
                const item = event as { type: string; message?: string };
                return item.type === 'error' && typeof item.message === 'string' ? [item.message] : [];
            });
            expect(errorMessages.filter((message) => message.includes('Failed to start agy acp'))).toHaveLength(0);
            expect(errorMessages.filter((message) => message.includes('not signed in'))).toHaveLength(1);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        } finally {
            void run?.catch(() => {});
            failStart(new Error('test cleanup'));
            setupSpy.mockRestore();
            queue.close();
        }
    });

    it('threads the start abort signal into session/new and cancels a blocked sign-in retry on terminal exit', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const retrying = new FakeAgyBackend();
        let releaseNewSession!: (error: Error) => void;
        retrying.newSessionGate = (signal) => new Promise((_resolve, reject) => {
            releaseNewSession = reject;
            signal?.addEventListener('abort', () => reject(new Error('session/new retry aborted')), { once: true });
        });
        queue.push('first', REVIEW, 'local-1');

        let terminalHandlers!: RemoteLauncherTerminalHandlers;
        const setupSpy = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: RemoteLauncherTerminalHandlers) => void;
        }, 'setupTerminal').mockImplementation((handlers) => {
            terminalHandlers = handlers;
        });

        let run: Promise<'switch' | 'exit'> | undefined;
        try {
            ({ run } = launch(session, [signedOut, retrying]));
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                type: 'error',
                message: expect.stringContaining('not signed in')
            }));
            queue.push('second', REVIEW, 'local-2');
            await vi.waitFor(() => expect(retrying.calls).toEqual(['initialize', 'newSession']));

            await terminalHandlers.onExit();

            expect(retrying.newSessionSignal?.aborted).toBe(true);
            expect(retrying.disconnected).toBe(true);
            await expect(run).resolves.toBe('exit');
            const errorMessages = sessionEvents(client).flatMap((event) => {
                const item = event as { type: string; message?: string };
                return item.type === 'error' && typeof item.message === 'string' ? [item.message] : [];
            });
            expect(errorMessages.filter((message) => message.includes('Failed to start agy acp'))).toHaveLength(0);
            expect(errorMessages.filter((message) => message.includes('not signed in'))).toHaveLength(1);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        } finally {
            void run?.catch(() => {});
            releaseNewSession?.(new Error('test cleanup'));
            setupSpy.mockRestore();
            queue.close();
        }
    });

    it('threads the start abort signal into session/resume and cancels a blocked resume retry on kill', async () => {
        const { session, queue, client } = makeSession('agy-conv-old');
        const signedOut = new FakeAgyBackend();
        signedOut.resumeError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const retrying = new FakeAgyBackend();
        let releaseResume!: (error: Error) => void;
        retrying.resumeSessionGate = (signal) => new Promise((_resolve, reject) => {
            releaseResume = reject;
            signal?.addEventListener('abort', () => reject(new Error('session/resume retry aborted')), { once: true });
        });
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, retrying]);
        try {
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                type: 'error',
                message: expect.stringContaining('not signed in')
            }));
            queue.push('second', REVIEW, 'local-2');
            await vi.waitFor(() => expect(retrying.resumeCalls).toEqual(['agy-conv-old']));

            await session.kill();

            expect(retrying.resumeSessionSignal?.aborted).toBe(true);
            expect(retrying.disconnected).toBe(true);
            await expect(run).resolves.toBe('exit');
            const errorMessages = sessionEvents(client).flatMap((event) => {
                const item = event as { type: string; message?: string };
                return item.type === 'error' && typeof item.message === 'string' ? [item.message] : [];
            });
            expect(errorMessages.filter((message) => message.includes('Failed to start agy acp'))).toHaveLength(0);
            expect(errorMessages.filter((message) => message.includes('not signed in'))).toHaveLength(1);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        } finally {
            void run.catch(() => {});
            releaseResume?.(new Error('test cleanup'));
            queue.close();
        }
    });

    it('keeps a pending sign-in retry running when Stop arrives', async () => {
        const { session, queue, client } = makeSession();
        const signedOut = new FakeAgyBackend();
        signedOut.newSessionError = new Error('Authentication required');
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-out');
        const retrying = new FakeAgyBackend();
        let finishStart!: () => void;
        retrying.initializeGate = new Promise<void>((resolve) => { finishStart = resolve; });
        queue.push('first', REVIEW, 'local-1');

        const { run } = launch(session, [signedOut, retrying]);
        try {
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
                type: 'error',
                message: expect.stringContaining('not signed in')
            }));
            queue.push('second', REVIEW, 'local-2');
            await vi.waitFor(() => expect(retrying.calls).toEqual(['initialize']));

            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();

            expect(retrying.disconnected).toBe(false);
            finishStart();
            await vi.waitFor(() => expect(retrying.prompts).toHaveLength(1));
            expect(retrying.prompts[0]).toEqual([{ type: 'text', text: 'first\nsecond' }]);
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-1', 'local-2']));
            queue.close();
            await expect(run).resolves.toBe('exit');
        } finally {
            void run.catch(() => {});
            finishStart?.();
            queue.close();
        }
    });

    it('resumes the stored conversation without replay', async () => {
        const { session, queue } = makeSession('agy-conv-old');
        const backend = new FakeAgyBackend();
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.resumeCalls).toEqual(['agy-conv-old']);
        expect(backend.calls).toEqual(['initialize']);
        expect(session.sessionId).toBe('agy-conv-old');
    });

    it('restores a missing title from the native conversation when resuming', async () => {
        const readTitle = vi.spyOn(agyNativeTitle, 'readAgyConversationTitle').mockResolvedValue('Original task');
        const { session, queue, client } = makeSession('agy-conv-old');
        const backend = new FakeAgyBackend();
        queue.close();
        try {
            await launch(session, [backend]).run;
            const metadata = client.updateMetadata.mock.calls
                .reduce((current, [update]) => (update as (m: object) => object)(current), {});
            expect(metadata).toMatchObject({ summary: { text: 'Original task' } });
            expect(readTitle).toHaveBeenCalledWith('agy-conv-old');
        } finally {
            readTitle.mockRestore();
        }
    });

    it('starts a new conversation when resume fails and says so', async () => {
        const { session, queue, client } = makeSession('agy-conv-gone');
        const backend = new FakeAgyBackend();
        backend.resumeError = new Error('conversation not found');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.calls).toEqual(['initialize', 'newSession']);
        expect(session.sessionId).toBe('agy-conv-new');
        expect(sessionEvents(client)).toContainEqual({
            type: 'message',
            message: 'Antigravity could not resume the conversation; starting a new one.'
        });
    });

    it('resumes in a fresh agy acp process when agy reports a sign-in after resume fails', async () => {
        const { session, queue, client } = makeSession('agy-conv-old');
        const stale = new FakeAgyBackend();
        stale.resumeError = new Error('Authentication required');
        const fresh = new FakeAgyBackend();
        vi.mocked(probeAgySignIn).mockResolvedValueOnce('signed-in');
        queue.close();

        await launch(session, [stale, fresh]).run;

        expect(stale.calls).toEqual(['initialize']);
        expect(stale.disconnected).toBe(true);
        expect(fresh.resumeCalls).toEqual(['agy-conv-old']);
        expect(fresh.calls).toEqual(['initialize']);
        expect(session.sessionId).toBe('agy-conv-old');
        expect(probeAgySignIn).toHaveBeenCalledTimes(1);
        expect(sessionEvents(client)).not.toContainEqual(expect.objectContaining({
            message: 'Antigravity could not resume the conversation; starting a new one.'
        }));
    });

    it('starts a new conversation after the fresh agy acp process cannot resume either', async () => {
        const { session, queue, client } = makeSession('agy-conv-gone');
        const stale = new FakeAgyBackend();
        stale.resumeError = new Error('conversation not found');
        const fresh = new FakeAgyBackend();
        fresh.resumeError = new Error('conversation not found');
        vi.mocked(probeAgySignIn).mockResolvedValue('signed-in');
        queue.close();

        await launch(session, [stale, fresh]).run;

        expect(fresh.resumeCalls).toEqual(['agy-conv-gone']);
        expect(fresh.calls).toEqual(['initialize', 'newSession']);
        expect(session.sessionId).toBe('agy-conv-new');
        expect(probeAgySignIn).toHaveBeenCalledTimes(2);
        expect(sessionEvents(client)).toContainEqual({
            type: 'message',
            message: 'Antigravity could not resume the conversation; starting a new one.'
        });
    });

    it('applies the ACP mode every turn and the model only when it changes', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        const flashLow: AgyMode = { permissionMode: 'request-review', model: 'gemini-3.8-flash', effort: 'low' };
        queue.push('one', flashLow, 'a');
        queue.push('two', { ...flashLow, permissionMode: 'always-proceed' }, 'b');
        queue.push('three', { ...flashLow, effort: 'high' }, 'c');
        queue.push('four', { ...flashLow, effort: 'high', permissionMode: 'plan' }, 'd');
        queue.push('five', { ...flashLow, effort: 'high', permissionMode: 'acceptEdits' }, 'e');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.prompts).toHaveLength(5);
        expect(backend.setModeCalls).toEqual(['default', 'default', 'default', 'plan', 'accept-edits']);
        expect(backend.setModelCalls).toEqual(['gemini-3.8-flash-low', 'gemini-3.8-flash-high']);
    });

    it('switches back to agy default model when the selection is cleared', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        queue.push('one', { permissionMode: 'request-review', model: 'gemini-3.8-flash', effort: 'low' }, 'a');
        queue.push('two', { permissionMode: 'request-review', model: null, effort: null }, 'b');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.setModelCalls).toEqual(['gemini-3.8-flash-low', 'gemini-4-argon-medium']);
    });

    it('restores the prompt instead of running it on the wrong model', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.setModelError = new Error('unknown model');
        queue.push('hello', { permissionMode: 'request-review', model: 'gemini-9-ultra' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.prompts).toEqual([]);
        expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: 'Failed to switch Antigravity model to gemini-9-ultra: unknown model'
        });
        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'hello' });
    });

    it('reports one usage total per turn after the turn output', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'done' });
            onUpdate({ type: 'usage', inputTokens: 100, outputTokens: 5, totalTokens: 105, cacheReadTokens: 10 });
            onUpdate({ type: 'usage', inputTokens: 50, outputTokens: 2, totalTokens: 52 });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const sent = client.sendAgentMessage.mock.calls.map(([message]) => message as { type: string });
        // No token_count: agy's usage is not a context size.
        expect(sent.map((message) => message.type)).toEqual(['message', 'round-summary']);
        expect(sent[1]).toMatchObject({
            type: 'round-summary',
            summary: {
                provider: 'agy',
                model: 'gemini-4-argon-medium',
                agy_usage: { input_tokens: 150, output_tokens: 7, cache_read_tokens: 10, total_tokens: 157 },
                duration_ms: expect.any(Number)
            }
        });
    });

    it('restores a prompt agy never started and relaunches after the process dies', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        first.promptScripts.push(async () => {
            const error = new Error('ACP transport closed');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            throw error;
        });
        const second = new FakeAgyBackend();
        queue.push('first try', REVIEW, 'a');
        queue.push('second try', { permissionMode: 'always-proceed' }, 'b');
        queue.close();

        const { run, created } = launch(session, [first, second]);
        await run;

        expect(created).toHaveLength(2);
        expect(first.disconnected).toBe(true);
        expect(second.resumeCalls).toEqual(['agy-conv-new']);
        expect(second.prompts).toEqual([[{ type: 'text', text: 'second try' }]]);
        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'first try' });
    });

    it('restarts and resumes agy before a turn when the process died while idle', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        const second = new FakeAgyBackend();
        queue.push('first', REVIEW, 'a');
        const { run, created } = launch(session, [first, second]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        first.alive = false;
        queue.push('after the crash', { permissionMode: 'always-proceed' }, 'b');
        await vi.waitFor(() => expect(second.prompts).toHaveLength(1));
        queue.close();
        await run;

        expect(created).toHaveLength(2);
        expect(second.resumeCalls).toEqual(['agy-conv-new']);
        expect(second.setModeCalls).toEqual(['default']);
        expect(second.prompts).toEqual([[{ type: 'text', text: 'after the crash' }]]);
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'after the crash' });
    });

    it('does not restore a prompt that already produced output', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            throw new Error('quota exhausted');
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: 'Antigravity prompt failed: quota exhausted'
        });
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'hello' });
    });

    it('cancels the running turn on Stop and keeps serving the queue', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let release!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'working' });
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push('long task', REVIEW, 'a');

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const abort = client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!;
        const aborted = abort();
        await vi.waitFor(() => expect(backend.cancelCalls).toEqual(['agy-conv-new']));
        release();
        await aborted;
        queue.push('next', REVIEW, 'b');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;

        expect(sessionEvents(client)).toContainEqual({ type: 'message', message: 'Turn aborted' });
        // Without steers, Stop leaves the handler running so agy's final
        // updates for the cancelled tool calls still render.
        expect(backend.abortSoftSteersCalls).toBe(0);
    });
});

describe('AgyAcpRemoteLauncher Stop', () => {
    it('keeps the session when Stop arrives while no turn is running', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.rpcHandlerManager.handlers.has(RPC_METHODS.Abort)).toBe(true));

        // A late or repeated Stop after the turn already ended.
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        queue.push('next', REVIEW, 'a');
        await vi.waitFor(() => expect(backend.prompts).toEqual([[{ type: 'text', text: 'next' }]]));
        expect(backend.disconnected).toBe(false);

        queue.close();
        await run;
    });

    it('restores a prompt that Stop cancelled before agy answered anything', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let cancelled!: () => void;
        backend.onCancel = () => cancelled?.();
        backend.promptScripts.push(async (onUpdate) => {
            // agy 1.5.2 echoes the prompt, then answers a cancel with a normal
            // `cancelled` result rather than an error.
            backend.echo!('build it');
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' });
    });

    it('still restores a prompt cancelled before output when acknowledged on send without an echo', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let cancelled!: () => void;
        backend.onCancel = () => cancelled?.();
        backend.promptScripts.push(async (onUpdate) => {
            // agy 1.5.11 does not echo user_message_chunk; cancel arrives before any output.
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['a']);

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
    });

    it('skips dispatch and restores the prompt when Stop arrives during the pre-send wait', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.preSendDelayMs = 150;
        let consumedAtOnSent: number | null = null;
        let cancelled!: () => void;
        backend.onCancel = () => { if (backend.promptInFlight) cancelled?.(); };
        backend.promptScripts.push(async (onUpdate) => {
            consumedAtOnSent = client.emitMessagesConsumed.mock.calls.length;
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['default']));
        expect(backend.prompts).toHaveLength(0);

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(consumedAtOnSent).toBeNull();
        expect(backend.prompts).toHaveLength(0);
        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['a']);
    });

    it('keeps a cancelled turn that already produced output', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let cancelled!: () => void;
        backend.onCancel = () => cancelled?.();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'starting' });
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['a']);
    });

    it('does not send a prompt when Stop arrives while agy switches the model', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let openGate!: () => void;
        backend.setModelGate = new Promise((resolve) => { openGate = resolve; });
        queue.push('build it', { permissionMode: 'request-review', model: 'gemini-3.8-flash', effort: 'low' }, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.rpcHandlerManager.handlers.has(RPC_METHODS.Abort)).toBe(true));
        await vi.waitFor(() => expect(session.thinking).toBe(true));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        openGate();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(backend.prompts).toEqual([]);
        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(sessionEvents(client)).toContainEqual({ type: 'message', message: 'Turn aborted' });
    });

    it('cancels again once a prompt that was still waiting to send reaches agy', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.preSendDelayMs = 150;
        backend.ignoreShouldSend = true;
        let release!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { release = resolve; });
        });
        backend.onCancel = () => { if (backend.promptInFlight) release(); };
        queue.push('long task', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['default']));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(backend.prompts).toHaveLength(1);
        expect(backend.cancelCalls).toHaveLength(2);
    });

    it('restarts agy when it ignores the cancel', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        first.promptScripts.push(async () => {
            await new Promise<void>((_resolve, reject) => {
                first.onDisconnect = () => {
                    const error = new Error('ACP transport closed');
                    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
                    reject(error);
                };
            });
        });
        const second = new FakeAgyBackend();
        queue.push('stuck', REVIEW, 'a');
        const { run, created } = launch(session, [first, second], { cancelHardStopMs: 50 });
        await vi.waitFor(() => expect(first.prompts).toHaveLength(1));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(first.disconnected).toBe(true);
        expect(sessionEvents(client)).toContainEqual({ type: 'message', message: 'Antigravity did not stop; restarting it.' });
        expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);

        queue.push('next', REVIEW, 'b');
        await vi.waitFor(() => expect(second.prompts).toHaveLength(1));
        queue.close();
        await run;
        expect(created).toHaveLength(2);
        expect(second.resumeCalls).toEqual(['agy-conv-new']);
    });

    it('does not reopen the bridge when forced foreground retirement fails', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        first.disconnectError = new Error('process still running');
        first.promptScripts.push(() => new Promise<void>((_resolve, reject) => {
            first.onDisconnect = () => reject(new Error('connection closed'));
        }));
        const second = new FakeAgyBackend();
        queue.push('stuck', REVIEW, 'a');
        const { run, created } = launch(session, [first, second], { cancelHardStopMs: 50 });
        await vi.waitFor(() => expect(first.prompts).toHaveLength(1));
        const bridgeOpts = mcpBridgeHarness.calls.at(-1)!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        queue.push('next', REVIEW, 'b');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual(expect.objectContaining({
            type: 'error', message: expect.stringContaining('could not be stopped safely')
        })));
        await run;
        expect(created).toHaveLength(1);
        await expect(bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {}))
            .resolves.toMatchObject({ approved: false });
        expect(queue.peekByLocalId('b')?.message).toBe('next');
    });
});

describe('AgyAcpRemoteLauncher steer', () => {
    type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;

    async function startHeldTurn(backend: FakeAgyBackend, mode: AgyMode = REVIEW) {
        const { session, queue, client } = makeSession();
        let releaseFirst!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { releaseFirst = resolve; });
            onUpdate({ type: 'usage', inputTokens: 100, outputTokens: 4, totalTokens: 104 });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('run the tests', mode, 'first');
        const { run, created } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const handlers = client.rpcHandlerManager.handlers as Handlers;
        return { session, queue, client, run, created, handlers, releaseFirst: () => releaseFirst() };
    }

    it('injects a queued message into the running turn and ends the turn with the steer', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);

        queue.push('also lint', REVIEW, 'steer-1');
        const result = await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });

        expect(result).toEqual({ steered: true });
        expect(backend.steerPrompts).toEqual([[{ type: 'text', text: 'also lint' }]]);
        expect(client.setSteerDeliveryState).toHaveBeenCalledWith(['steer-1'], 'dispatching');
        expect(queue.size()).toBe(0);

        // agy answers the interrupted request at once; the turn goes on.
        releaseFirst();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });
        expect(steeringStates(client).at(-1)).toBe(true);

        const steer = backend.steerCompletions[0]!;
        steer.onUsage?.({ type: 'usage', inputTokens: 50, outputTokens: 6, totalTokens: 56 });
        steer.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        const summaries = roundSummaries(client);
        expect(summaries).toHaveLength(1);
        expect(summaries[0]!.agy_usage).toMatchObject({ input_tokens: 150, output_tokens: 10 });
        expect(steeringStates(client).at(-1)).toBe(false);
    });

    it('places the steer in the transcript when agy folds it in, not when the turn ends', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });

        backend.echo!('run the tests');
        backend.echo!('also lint');

        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        releaseFirst();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
        expect(client.emitMessagesConsumed.mock.calls.filter(([ids]) => (ids as string[])[0] === 'steer-1')).toHaveLength(1);
    });

    it('keeps an echoed steer delivered when Stop cancels the turn afterwards', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });
        backend.echo!('also lint');
        backend.onCancel = () => {
            releaseFirst();
            backend.steerCompletions[0]!.resolve('cancelled');
        };

        await handlers.get(RPC_METHODS.Abort)!();

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        queue.close();
        await run;
    });

    it('tells the hub the session runs on agy acp before agy has started', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let started!: () => void;
        backend.initializeGate = new Promise((resolve) => { started = resolve; });
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.calls).toEqual(['initialize']));

        const metadata = client.updateMetadata.mock.calls
            .reduce((current, [update]) => (update as (m: object) => object)(current), {});
        expect(metadata).toMatchObject({ agyProtocol: 'acp' });
        queue.push('early', REVIEW, 'early-1');
        const steer = (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.SteerQueuedMessage);
        expect(await steer?.({ localId: 'early-1' })).toEqual({ steered: false, error: 'No active steerable turn' });

        started();
        await vi.waitFor(() => expect(backend.prompts).toEqual([[{ type: 'text', text: 'early' }]]));
        queue.close();
        await run;
    });

    it('refuses to steer when no turn is running and keeps the message queued', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.rpcHandlerManager.handlers.has(RPC_METHODS.SteerQueuedMessage)).toBe(true));

        queue.push('later', REVIEW, 'idle-1');
        const result = await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'idle-1' });

        expect(result).toEqual({ steered: false, error: 'No active steerable turn' });
        expect(backend.steerPrompts).toEqual([]);
        await vi.waitFor(() => expect(backend.prompts).toEqual([[{ type: 'text', text: 'later' }]]));
        queue.close();
        await run;
    });

    it('does not steer a message queued under a different mode', async () => {
        const backend = new FakeAgyBackend();
        const { queue, run, handlers, releaseFirst } = await startHeldTurn(backend);

        queue.push('plan it instead', { permissionMode: 'plan' }, 'other-mode');
        const result = await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'other-mode' });

        expect(result).toEqual({ steered: false, error: 'Queued message mode differs from the active turn' });
        expect(backend.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(1);
        releaseFirst();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;
    });

    it('puts the message back when agy cannot take the steer', async () => {
        const backend = new FakeAgyBackend();
        backend.steerDispatchError = new Error('stdin closed');
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);

        queue.push('also lint', REVIEW, 'steer-1');
        const result = await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });

        expect(result).toEqual({ steered: false, error: 'Failed to steer into the active turn' });
        expect(client.setSteerDeliveryState).toHaveBeenLastCalledWith(['steer-1'], 'queued');
        expect(queue.size()).toBe(1);
        releaseFirst();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        expect(backend.prompts[1]).toEqual([{ type: 'text', text: 'also lint' }]);
        queue.close();
        await run;
    });

    it('Stop cancels the turn, releases an open steer, and holds it for Retry', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });
        backend.onCancel = () => {
            releaseFirst();
            backend.steerCompletions[0]!.resolve('cancelled');
        };

        await handlers.get(RPC_METHODS.Abort)!();

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(backend.cancelCalls).toEqual(['agy-conv-new']);
        // agy answered the steer, so this turn's handler keeps running.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(backend.abortSoftSteersCalls).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });
        queue.close();
        await run;
    });

    it('Stop drops a steer agy never answers and stops agy (no late approvals)', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client, run, created, handlers, releaseFirst } = await startHeldTurn(backend);
        session.setPermissionMode('always-proceed');
        queue.push('also lint', REVIEW, 'steer-1');
        await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });
        releaseFirst();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });

        await handlers.get(RPC_METHODS.Abort)!();

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        // A late request from the stopped process is cancelled, not auto-approved.
        backend.permissionHandler!({
            id: 'late', sessionId: 'agy-conv-new', toolCallId: 'call_late', title: 'rm -rf build', kind: 'execute',
            rawInput: { CommandLine: 'rm -rf build' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
        });
        await vi.waitFor(() => expect(backend.permissionResponses.at(-1)).toEqual({ outcome: 'cancelled' }));
        expect(backend.permissionResponses).not.toContainEqual({ outcome: 'selected', optionId: 'allow' });
        // Usage the dropped steer reports later is not a new turn.
        const usageEvents = () => roundSummaries(client).length;
        const before = usageEvents();
        backend.steerCompletions[0]!.onUsage?.({ type: 'usage', inputTokens: 9, outputTokens: 9 });
        expect(usageEvents()).toBe(before);
        // The row is held for Retry/Cancel instead of staying "dispatching".
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });
        // agy restarts before the next turn so the abandoned request cannot leak into it.
        queue.push('next', REVIEW, 'next');
        await vi.waitFor(() => expect(created).toHaveLength(2));
        queue.close();
        await run;
    });

    it('acknowledges a steer once when it is retried after a failed dispatch', async () => {
        const backend = new FakeAgyBackend();
        backend.steerDispatchError = new Error('stdin closed');
        const { queue, client, run, handlers, releaseFirst } = await startHeldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' }))
            .toEqual({ steered: false, error: 'Failed to steer into the active turn' });

        backend.steerDispatchError = null;
        expect(await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.echo!('also lint');
        // The failed first attempt must not swallow the retried steer's echo.
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        releaseFirst();
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(client.emitMessagesConsumed.mock.calls.filter(([ids]) => (ids as string[])[0] === 'steer-1')).toHaveLength(1);
    });
});

describe('AgyAcpRemoteLauncher delivery and recovery', () => {
    type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;
    const steerRpc = (client: ReturnType<typeof makeClient>) =>
        (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.SteerQueuedMessage)!;
    const abortRpc = (client: ReturnType<typeof makeClient>) =>
        (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!;
    const indeterminate = () => {
        const error = new Error('ACP transport closed');
        Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
        return error;
    };

    async function heldTurn(backend: FakeAgyBackend, mode: AgyMode = REVIEW) {
        const { session, queue, client } = makeSession();
        let release!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push('run the tests', mode, 'first');
        const { run, created } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        return { session, queue, client, run, created, release: () => release() };
    }

    const rejected = () => Object.assign(
        new Error("Can't add this prompt to session: the running prompt is waiting for a permission or question answer"),
        { code: -32603 }
    );

    it('keeps a rejected steer queued and runs it next', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });

        backend.steerCompletions[0]!.reject(rejected());
        await vi.waitFor(() => expect(queue.size()).toBe(1));
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });

        release();
        await vi.waitFor(() => expect(backend.prompts).toEqual([
            [{ type: 'text', text: 'run the tests' }],
            [{ type: 'text', text: 'also lint' }]
        ]));
        queue.close();
        await run;
    });

    it("does not take the prompt's own echo for a steer whose text it contains", async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let release!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push('run the tests and then lint', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // The steer is sent before agy echoes the prompt.
        queue.push('lint', REVIEW, 'steer-1');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.echo!('run the tests and then lint');
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });

        backend.steerCompletions[0]!.reject(rejected());
        await vi.waitFor(() => expect(queue.size()).toBe(1));
        release();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;
    });

    it('credits an echo to the steer it spells out when another steer is a substring of it', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('lint', REVIEW, 'short');
        queue.push('fix lint errors', REVIEW, 'long');
        expect(await steerRpc(client)({ localId: 'short' })).toEqual({ steered: true });
        expect(await steerRpc(client)({ localId: 'long' })).toEqual({ steered: true });

        backend.echo!('fix lint errors');
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['long'], { steered: true });
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['short'], { steered: true });
        backend.echo!('lint');
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['short'], { steered: true });

        release();
        for (const steer of backend.steerCompletions) steer.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    });

    it('restores the prompt after Stop when the only steer was rejected', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client } = makeSession();
        let cancelled!: () => void;
        backend.onCancel = () => cancelled?.();
        backend.promptScripts.push(async (onUpdate) => {
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.steerCompletions[0]!.reject(rejected());
        await vi.waitFor(() => expect(queue.size()).toBe(1));

        await abortRpc(client)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' }));
        queue.close();
        await run;
    });

    it('does not drop a steer agy answered while HAPI still drains its output', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release, created } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.onCancel = () => {
            release();
            // agy answers the steer at once; its late output keeps HAPI busy
            // past the steer grace period.
            backend.steerCompletions[0]!.answer();
        };

        await abortRpc(client)();
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        expect(backend.disconnected).toBe(false);

        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
        expect(created).toHaveLength(1);
    });

    it('leaves the tool run and the wait for an approval out of tok/s', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let approvalAnswered!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            await new Promise((resolve) => setTimeout(resolve, 40));
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise((resolve) => setTimeout(resolve, 200));
            onUpdate({ type: 'tool_result', id: 't1', output: 'ok', status: 'completed' });
            backend.permissionHandler!({
                id: 'p1', sessionId: 'agy-conv-new', toolCallId: 'call_p1', title: 'rm -rf build', kind: 'execute',
                rawInput: { CommandLine: 'rm -rf build' },
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
            });
            await new Promise<void>((resolve) => { approvalAnswered = resolve; });
            onUpdate({ type: 'text', text: 'done' });
            await new Promise((resolve) => setTimeout(resolve, 40));
            onUpdate({ type: 'usage', inputTokens: 10, outputTokens: 30, thoughtTokens: 10 });
        });
        queue.push('clean up', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toEqual(['p1']));
        await new Promise((resolve) => setTimeout(resolve, 200));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: 'p1', approved: true });
        approvalAnswered();
        queue.close();
        await run;

        const summary = client.sendAgentMessage.mock.calls
            .map(([message]) => message as { type: string; summary?: { duration_ms?: number; generation_ms?: number; generation_output_tokens?: number } })
            .find((message) => message.type === 'round-summary')!.summary!;
        expect(summary.duration_ms).toBeGreaterThanOrEqual(480);
        // About 80 ms of generation: the 200 ms tool run and the ~200 ms
        // approval wait are left out.
        expect(summary.generation_ms).toBeGreaterThanOrEqual(60);
        expect(summary.generation_ms).toBeLessThan(200);
        expect(summary.generation_output_tokens).toBe(40);
    });

    it('times the round from sending the prompt to agy answering', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.preSendDelayMs = 150;
        backend.postResponseDrainMs = 150;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'done' });
            onUpdate({ type: 'usage', inputTokens: 10, outputTokens: 1 });
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const summary = client.sendAgentMessage.mock.calls
            .map(([message]) => message as { type: string; summary?: { duration_ms?: number } })
            .find((message) => message.type === 'round-summary')!.summary!;
        expect(summary.duration_ms).toBeLessThan(100);
    });

    it('does not report a start failure or fall back when the session is killed while agy starts', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let failStart!: (error: Error) => void;
        backend.initializeGate = new Promise((_resolve, reject) => { failStart = reject; });
        backend.onDisconnect = () => failStart(new Error('ACP transport closed'));
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.calls).toEqual(['initialize']));

        await session.kill();
        queue.close();

        await expect(run).resolves.toBe('exit');
        expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);
    });

    it('unpublishes its MCP URL before kill returns while ACP initialization is still waiting', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let failStart!: (error: Error) => void;
        backend.initializeGate = new Promise((_resolve, reject) => { failStart = reject; });
        const { run } = launch(session, [backend]);
        const stopsBefore = mcpBridgeHarness.stop.mock.calls.length;
        await vi.waitFor(() => expect(backend.calls).toEqual(['initialize']));
        // What startHappyServer published once the bridge was listening.
        client.updateMetadata((metadata: object) => ({ ...metadata, hapiMcpUrl: 'http://127.0.0.1:0/mcp' }));
        expect(metadataOf(client).hapiMcpUrl).toBe('http://127.0.0.1:0/mcp');

        await session.kill();
        // The runner archives the session and closes the client as soon as kill
        // returns, so the launcher's own cleanup is too late to unpublish here.
        expect(metadataOf(client).hapiMcpUrl).toBeUndefined();

        failStart(new Error('ACP transport closed'));
        queue.close();
        await run;
        // One stop for the launcher, however many teardown paths ran.
        expect(mcpBridgeHarness.stop.mock.calls.length - stopsBefore).toBe(1);
    });

    it('holds steers that a later steer answered early when Stop comes before their echo', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        let cancelled = false;
        backend.onCancel = () => {
            if (cancelled) return;
            cancelled = true;
            release();
            for (const steer of backend.steerCompletions) steer.resolve('cancelled');
        };
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('and format', REVIEW, 'steer-2');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        expect(await steerRpc(client)({ localId: 'steer-2' })).toEqual({ steered: true });
        // The second steer interrupts the first one's request: agy answers it
        // at once, while the tool call and the turn go on.
        backend.steerCompletions[0]!.resolve('end_turn');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });

        await abortRpc(client)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });
        queue.close();
        await run;
    });

    it('holds an early-answered steer when agy dies before its echo', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('and format', REVIEW, 'steer-2');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        expect(await steerRpc(client)({ localId: 'steer-2' })).toEqual({ steered: true });
        // The second steer answers the first one's request at once; then agy
        // exits before echoing either.
        release();
        backend.steerCompletions[0]!.resolve('end_turn');
        await new Promise((resolve) => setTimeout(resolve, 20));
        backend.alive = false;
        backend.steerCompletions[1]!.reject(indeterminate());
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });
        queue.close();
        await run;
    });

    it('confirms an early-answered steer at its echo, or when the turn ends without one', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('and format', REVIEW, 'steer-2');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        expect(await steerRpc(client)({ localId: 'steer-2' })).toEqual({ steered: true });
        backend.steerCompletions[0]!.resolve('end_turn');

        backend.echo!('run the tests');
        backend.echo!('also lint');
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-2'], { steered: true });

        // agy never echoes the second steer; the turn still ends normally.
        release();
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-2'], { steered: true });
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        queue.close();
        await run;
    });

    it('refuses a steer that arrives after Stop and stops offering Steer at once', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);

        await abortRpc(client)();
        // agy has not answered the cancel yet.
        expect(steeringStates(client).at(-1)).toBe(false);
        queue.push('also lint', REVIEW, 'late');
        const result = await steerRpc(client)({ localId: 'late' });

        expect(result).toEqual({ steered: false, error: 'No active steerable turn' });
        expect(backend.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(1);
        release();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;
    });

    it('restarts agy again after a relaunch that failed half-way', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        const broken = new FakeAgyBackend();
        broken.resumeError = new Error('conversation not found');
        broken.newSessionError = new Error('session/new failed');
        const third = new FakeAgyBackend();
        queue.push('one', REVIEW, 'a');
        const { run, created } = launch(session, [first, broken, third]);
        await vi.waitFor(() => expect(first.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        first.alive = false;
        queue.push('two', REVIEW, 'b');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'two' }));
        expect(broken.disconnected).toBe(true);
        queue.push('three', REVIEW, 'c');
        await vi.waitFor(() => expect(third.prompts).toHaveLength(1));
        queue.close();
        await run;

        expect(created).toHaveLength(3);
        expect(broken.prompts).toEqual([]);
        expect(third.resumeCalls).toEqual(['agy-conv-new']);
        expect(third.setModeCalls).toEqual(['default']);
        expect(sessionEvents(client)).toContainEqual({
            type: 'error',
            message: 'Failed to restart Antigravity: session/new failed'
        });
    });

    it('approves once in always-proceed even when agy offers a standing grant', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {
            backend.permissionHandler!({
                id: 'p1', sessionId: 'agy-conv-new', toolCallId: 'call_p1', title: 'git push', kind: 'execute',
                rawInput: { CommandLine: 'git push' },
                options: [
                    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
                    { optionId: 'once', name: 'Allow', kind: 'allow_once' }
                ]
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        queue.push('push it', { permissionMode: 'always-proceed' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.permissionResponses).toEqual([{ outcome: 'selected', optionId: 'once' }]);
    });

    it('leaves an agy question permission request to the user in always-proceed', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {
            backend.permissionHandler!({
                id: 'q1', sessionId: 'agy-conv-new', toolCallId: 'call_q', title: 'Run ask_question', kind: 'other',
                rawInput: { questions: [{ question: 'RED or BLUE?', options: ['RED', 'BLUE'] }] },
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        queue.push('ask me', { permissionMode: 'always-proceed' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        // Pending for the user during the turn; the turn end answers it `cancelled`.
        expect(backend.permissionResponses).toEqual([{ outcome: 'cancelled' }]);
        const requested = client.updateAgentState.mock.calls
            .map(([update]) => (update as (state: object) => { requests?: Record<string, unknown> })({}).requests)
            .some((requests) => requests?.q1 !== undefined);
        expect(requested).toBe(true);
    });

    it('matches a steer echo split across chunks and spacing', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('Additional instructions:\n- End with BANANA.\n-   Keep it short.  ', REVIEW, 'steer-1');
        await steerRpc(client)({ localId: 'steer-1' });

        backend.echo!('Additional instructions:\n- End with');
        expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-1'], { steered: true });
        backend.echo!(' BANANA.\n- Keep it short.');

        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-1'], { steered: true });
        release();
        backend.steerCompletions[0]!.resolve('end_turn');
        queue.close();
        await run;
    });

    it('confirms delivery only once agy takes the prompt', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let openGate!: () => void;
        backend.setModelGate = new Promise((resolve) => { openGate = resolve; });
        backend.promptScripts.push(async (onUpdate) => {
            backend.echo!('build it');
            onUpdate({ type: 'text', text: 'done' });
        });
        queue.push('build it', { permissionMode: 'request-review', model: 'gemini-3.8-flash', effort: 'low' }, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['default']));

        expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
        openGate();
        await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['a']));
        queue.close();
        await run;
        expect(client.emitMessagesConsumed).toHaveBeenCalledTimes(1);
    });

    it('keeps a steer queued when the prompt has not reached agy yet', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.preSendDelayMs = 150;
        queue.push('first', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['default']));

        queue.push('early steer', REVIEW, 'early');
        const result = await steerRpc(client)({ localId: 'early' });

        expect(result).toEqual({ steered: false, error: 'Failed to steer into the active turn' });
        expect(queue.size()).toBe(1);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;
    });

    it('keeps the HAPI turn open for a steer sent while the answer drains', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.postResponseDrainMs = 200;
        queue.push('first', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(backend.promptInFlight).toBe(false));

        queue.push('one more thing', REVIEW, 'late');
        expect(await steerRpc(client)({ localId: 'late' })).toEqual({ steered: true });
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });

        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['late'], { steered: true });
        queue.close();
        await run;
    });

    it('holds a steer when agy dies after the interrupted request returned', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        await steerRpc(client)({ localId: 'steer-1' });
        release();
        await new Promise((resolve) => setTimeout(resolve, 20));

        backend.alive = false;
        backend.steerCompletions[0]!.reject(indeterminate());

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'run the tests' });
        queue.close();
        await run;
    });

    it('totals the usage agy 1.5.2 reported for a steered turn', async () => {
        const results = agySteeredTurn.frames
            .filter((frame) => frame.direction === 'agy->client' && 'result' in frame.message)
            .map((frame) => (frame.message as unknown as { result: { usage: Record<string, number> } }).result.usage);
        const toUsage = (u: Record<string, number>) => ({
            type: 'usage' as const, inputTokens: u.inputTokens!, outputTokens: u.outputTokens!,
            totalTokens: u.totalTokens, thoughtTokens: u.thoughtTokens, cacheReadTokens: u.cachedReadTokens
        });
        const backend = new FakeAgyBackend();
        let steered!: () => void;
        const steerSent = new Promise<void>((resolve) => { steered = resolve; });
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            // agy answers the interrupted request as soon as the steer arrives.
            await steerSent;
            onUpdate(toUsage(results[0]!));
        });
        const { session, queue, client } = makeSession();
        queue.push('run the tests', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steerRpc(client)({ localId: 'steer-1' })).toEqual({ steered: true });
        steered();
        await vi.waitFor(() => expect(backend.promptInFlight).toBe(false));
        backend.steerCompletions[0]!.onUsage?.(toUsage(results[1]!));
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        const summaries = roundSummaries(client);
        expect(summaries).toHaveLength(1);
        expect(summaries[0]).toMatchObject({
            provider: 'agy',
            model: 'gemini-4-argon-medium',
            agy_usage: {
                input_tokens: 15172 + 15286,
                output_tokens: 44 + 14,
                thinking_tokens: 0,
                cache_read_tokens: 0,
                total_tokens: 15216 + 15300
            },
            duration_ms: expect.any(Number)
        });
    });
});

describe('AgyAcpRemoteLauncher permissions', () => {
    const commandRequest = (id: string): PermissionRequest => ({
        id,
        sessionId: 'agy-conv-new',
        toolCallId: `call_${id}`,
        title: 'grep -n think notes.md',
        kind: 'execute',
        rawInput: { CommandLine: 'grep -n think notes.md' },
        options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
        ]
    });

    it.each([
        ['request-review' as const, []],
        ['always-proceed' as const, [{ outcome: 'selected', optionId: 'allow' }]]
    ])('in %s, a command mentioning a HAPI tool hint gets %j', async (permissionMode, expected) => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {
            backend.permissionHandler!(commandRequest('p1'));
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        queue.push('hello', { permissionMode }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        // The turn-end cancelAll answers anything still pending with cancelled.
        expect(backend.permissionResponses.filter((response) =>
            (response as { outcome: string }).outcome === 'selected')).toEqual(expected);
    });
    it('refuses a steer while agy waits for an approval, keeping the message queued', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let finish!: () => void;
        backend.promptScripts.push(async () => {
            backend.permissionHandler!(commandRequest('p1'));
            await new Promise<void>((resolve) => { finish = resolve; });
        });
        queue.push('run it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toEqual(['p1']));

        queue.push('also lint', REVIEW, 'steer-1');
        const steer = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
        // agy rejects a prompt while an approval is open (-32603).
        expect(await steer({ localId: 'steer-1' })).toEqual({
            steered: false,
            error: 'Antigravity is waiting for your approval or answer; respond to it, then steer'
        });
        expect(backend.steerPrompts).toEqual([]);
        expect(client.setSteerDeliveryState).not.toHaveBeenCalled();
        expect(queue.size()).toBe(1);

        finish();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;
    });
});

describe('AgyAcpRemoteLauncher questions', () => {
    it('never answers an agy question, even in always-proceed', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        // agy 1.5.2 asks without an elicitation capability like this: an
        // ask_question tool call left pending, the question as text, end_turn.
        // The user answers with the next message.
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({
                type: 'tool_call', id: 'call_q', name: 'Run ask_question', kind: 'other', status: 'pending',
                input: { questions: [{ question: 'RED or BLUE?', options: ['RED', 'BLUE'], is_multi_select: false }] }
            });
            onUpdate({ type: 'text', text: 'RED or BLUE?\n- [1] RED\n- [2] BLUE' });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('ask me', { permissionMode: 'always-proceed' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.permissionResponses).toEqual([]);
        expect(client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'message', message: 'RED or BLUE?\n- [1] RED\n- [2] BLUE'
        }));
        expect(sessionEvents(client)).toContainEqual({ type: 'ready' });
    });
});

describe('AgyAcpRemoteLauncher tool cards', () => {
    const toolMessages = (client: ReturnType<typeof makeClient>) => client.sendAgentMessage.mock.calls
        .map(([message]) => message as Record<string, unknown>)
        .filter((message) => message.type === 'tool-call' || message.type === 'tool-call-result');

    it('shows agy tools as their canonical cards and cleans the command result', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            const args = { CommandLine: 'ls', WaitMsBeforeAsync: 5000, toolSummary: 'List files' };
            onUpdate({
                type: 'tool_call', id: 'c1', name: 'ls', input: args, status: 'in_progress',
                title: 'ls', kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            onUpdate({
                type: 'tool_result', id: 'c1', status: 'completed',
                output: { output: 'Command exited with code 0.\n\nCommand output:\na\r\nb\r\n', exit_code: 0 }
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('go', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(toolMessages(client)).toMatchObject([
            { type: 'tool-call', callId: 'c1', name: 'Bash', input: { command: 'ls', description: 'List files' } },
            { type: 'tool-call-result', callId: 'c1', output: { stdout: 'a\nb', exit_code: 0 } }
        ]);
    });

    it('closes a command agy moved to the background at the end of the turn, and the real result replaces it', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const args = { CommandLine: 'sleep 30', WaitMsBeforeAsync: 5000 };
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({
                type: 'tool_call', id: 'bg', name: 'sleep 30', input: args, status: 'in_progress',
                kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        backend.promptScripts.push(async (onUpdate) => {
            // agy reports the completion inside the next prompt's stream.
            onUpdate({
                type: 'tool_call', id: 'bg', name: 'sleep 30', input: args, status: 'in_progress',
                kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            onUpdate({
                type: 'tool_result', id: 'bg', status: 'completed',
                output: { output: 'Command exited with code 0.\n\nCommand output:\ndone', exit_code: 0 }
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('start it', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(toolMessages(client).filter((m) => m.type === 'tool-call-result')).toMatchObject([
            { callId: 'bg', output: { stdout: expect.stringContaining('background') }, is_error: false }
        ]);

        queue.push('next', REVIEW, 'b');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.close();
        await run;

        const results = toolMessages(client).filter((m) => m.type === 'tool-call-result');
        expect(results).toHaveLength(2);
        expect(results[1]).toMatchObject({ callId: 'bg', output: { stdout: 'done', exit_code: 0 } });
    });

    it('does not call a command that never started a background command', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            const args = { CommandLine: 'rm -rf x' };
            onUpdate({
                type: 'tool_call', id: 'd', name: 'rm -rf x', input: args, status: 'in_progress',
                kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            // Waiting for approval; the user denies and agy ends the turn.
            onUpdate({
                type: 'tool_call', id: 'd', name: 'rm -rf x', input: args, status: 'pending',
                kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('go', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(toolMessages(client).filter((m) => m.type === 'tool-call-result')).toEqual([]);
    });

    it('does not close a command that finished or a turn that was cancelled', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({
                type: 'tool_call', id: 'x', name: 'x', input: {}, status: 'in_progress',
                kind: 'execute', nativeName: 'run_command', nativeArgs: { CommandLine: 'x' }
            });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('go', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(toolMessages(client).filter((m) => m.type === 'tool-call-result')).toEqual([]);
    });
});

describe('agy ACP helpers', () => {
    it('maps HAPI permission modes to agy ACP modes', () => {
        expect(agyAcpModeForPermission('request-review')).toBe('default');
        expect(agyAcpModeForPermission('always-proceed')).toBe('default');
        expect(agyAcpModeForPermission('acceptEdits')).toBe('accept-edits');
        expect(agyAcpModeForPermission('plan')).toBe('plan');
        expect(agyAcpModeForPermission(undefined)).toBe('default');
    });

    it('builds agy model ids from the stored model and effort', () => {
        expect(resolveAgyAcpModelId('gemini-3.8-flash', 'low', null)).toBe('gemini-3.8-flash-low');
        expect(resolveAgyAcpModelId('gpt-oss-120b-medium', null, null)).toBe('gpt-oss-120b-medium');
        expect(resolveAgyAcpModelId('gemini-3.8-flash-high', 'low', null)).toBe('gemini-3.8-flash-high');
        expect(resolveAgyAcpModelId(null, null, 'gemini-4-argon-medium')).toBe('gemini-4-argon-medium');
        expect(resolveAgyAcpModelId(null, 'high', 'gemini-4-argon-medium')).toBe('gemini-4-argon-high');
        expect(resolveAgyAcpModelId(undefined, undefined, null)).toBeNull();
    });

    it('takes tool runs and waits for the user out of the generation time', () => {
        // A tool run and, separately, a wait for an approval.
        expect(generationTimeMs(0, 10_000, [{ start: 1_000, end: 4_000 }, { start: 6_000, end: 7_000 }])).toBe(6_000);
        // A steered turn: windows from both requests, in any order.
        expect(generationTimeMs(0, 20_000, [{ start: 12_000, end: 15_000 }, { start: 2_000, end: 8_000 }])).toBe(11_000);
        // An approval wait inside a tool's span counts once.
        expect(generationTimeMs(0, 10_000, [{ start: 1_000, end: 6_000 }, { start: 2_000, end: 3_000 }, { start: 5_000, end: 8_000 }])).toBe(3_000);
        // Cancelled mid-tool: the open window ends with the round; spans
        // outside the round do not count.
        expect(generationTimeMs(1_000, 5_000, [{ start: 0, end: 2_000 }, { start: 3_000, end: null }])).toBe(1_000);
        // No answer, or nothing left but tools.
        expect(generationTimeMs(0, null, [])).toBeNull();
        expect(generationTimeMs(null, 5_000, [])).toBeNull();
        expect(generationTimeMs(0, 5_000, [{ start: 0, end: 5_000 }])).toBe(0);
    });

    it('reports generation tokens, thinking included, only with a positive generation time', () => {
        const usage = { type: 'usage' as const, inputTokens: 100, outputTokens: 40, thoughtTokens: 20 };
        expect(agyRoundSummary(usage, 9_000, null, 3_000.4).summary).toMatchObject({
            generation_ms: 3_000,
            generation_output_tokens: 60
        });
        for (const generationMs of [null, 0, -5]) {
            const summary = agyRoundSummary(usage, 9_000, null, generationMs).summary;
            expect(summary).not.toHaveProperty('generation_ms');
            expect(summary).not.toHaveProperty('generation_output_tokens');
        }
        expect(agyRoundSummary({ ...usage, outputTokens: 0, thoughtTokens: 0 }, 9_000, null, 3_000).summary)
            .not.toHaveProperty('generation_ms');
    });

    it('totals usage across the requests of one turn', () => {
        const first = { type: 'usage' as const, inputTokens: 10, outputTokens: 1, thoughtTokens: 2 };
        const second = { type: 'usage' as const, inputTokens: 20, outputTokens: 3, cacheReadTokens: 4 };
        expect(addAgyUsage(null, first)).toBe(first);
        expect(addAgyUsage(first, second)).toEqual({
            type: 'usage',
            inputTokens: 30,
            outputTokens: 4,
            totalTokens: undefined,
            thoughtTokens: 2,
            cacheReadTokens: 4,
            cacheCreationTokens: undefined
        });
    });
});

describe('AgyAcpRemoteLauncher steer state matrix', () => {
    type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;
    const rpc = (client: ReturnType<typeof makeClient>, method: string) =>
        (client.rpcHandlerManager.handlers as Handlers).get(method)!;
    const lost = () => {
        const error = new Error('ACP transport closed');
        Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
        return error;
    };
    const consumedSteer = (client: ReturnType<typeof makeClient>, localId: string) =>
        client.emitMessagesConsumed.mock.calls.some(([ids, opts]) =>
            (ids as string[])[0] === localId && (opts as { steered?: boolean } | undefined)?.steered === true);

    async function heldTurn(backend: FakeAgyBackend, prompt = 'run the tests') {
        const { session, queue, client } = makeSession();
        let release!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push(prompt, REVIEW, 'first');
        const { run, created } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        return { session, queue, client, run, created, release: () => release() };
    }

    it('refuses to steer a control command and keeps it queued', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.pushIsolated('/compact', REVIEW, 'control');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'control' }))
            .toEqual({ steered: false, error: 'Control commands cannot be steered' });
        expect(backend.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(1);
        release();
        queue.close();
        await run;
    });

    it('refuses to steer a message that is no longer queued', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'gone' }))
            .toEqual({ steered: false, error: 'Message not in queue' });
        expect(backend.steerPrompts).toEqual([]);
        release();
        queue.close();
        await run;
    });

    it('holds a steer whose delivery state the hub could not record, without sending it', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        client.setSteerDeliveryState.mockResolvedValueOnce(false);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' }))
            .toEqual({ steered: false, error: 'Steer state is indeterminate' });
        expect(backend.steerPrompts).toEqual([]);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        release();
        queue.close();
        await run;
    });

    it.each([
        ['starting the request', 'start'],
        ['writing the request', 'dispatch']
    ])('holds a steer when agy is lost while %s', async (_label, stage) => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        if (stage === 'start') backend.steerStartError = lost();
        else backend.steerDispatchError = lost();
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' }))
            .toEqual({ steered: false, error: 'Steer outcome is being reconciled' });
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(consumedSteer(client, 'steer-1')).toBe(false);
        expect(queue.size()).toBe(0);
        release();
        queue.close();
        await run;
    });

    it('keeps a steer queued that arrives while agy restarts', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        const second = new FakeAgyBackend();
        let started!: () => void;
        const { run } = launch(session, [first, second]);
        queue.push('one', REVIEW, 'a');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        first.alive = false;
        second.initializeGate = new Promise((resolve) => { started = resolve; });
        queue.push('two', REVIEW, 'b');
        await vi.waitFor(() => expect(second.calls).toEqual(['initialize']));

        queue.push('also lint', REVIEW, 'steer-1');
        const result = await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' }) as { steered: boolean };
        expect(result.steered).toBe(false);
        expect(second.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(1);

        started();
        await vi.waitFor(() => expect(second.prompts).toEqual([
            [{ type: 'text', text: 'two' }],
            [{ type: 'text', text: 'also lint' }]
        ]));
        queue.close();
        await run;
    });

    it('confirms two steers that agy echoes in one chunk', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('lint', REVIEW, 'short');
        queue.push('fix the types', REVIEW, 'other');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'short' })).toEqual({ steered: true });
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'other' })).toEqual({ steered: true });
        backend.echo!('run the tests');
        backend.echo!('lint\nfix the types');
        expect(consumedSteer(client, 'short')).toBe(true);
        expect(consumedSteer(client, 'other')).toBe(true);

        // Stop afterwards does not undo either.
        backend.onCancel = () => {
            release();
            for (const steer of backend.steerCompletions) steer.resolve('cancelled');
        };
        await rpc(client, RPC_METHODS.Abort)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        queue.close();
        await run;
    });

    it('does not let a late echo from the previous turn expose the next prompt to a steer match', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client } = makeSession();
        let release!: () => void;
        backend.promptScripts.push(async () => {});
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push('first task', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        queue.push('run the tests and then lint', REVIEW, 'b');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        // A stray echo from the previous turn arrives first.
        backend.echo!('an earlier steer');
        queue.push('lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.echo!('run the tests and then lint');
        expect(consumedSteer(client, 'steer-1')).toBe(false);

        backend.echo!('lint');
        expect(consumedSteer(client, 'steer-1')).toBe(true);
        release();
        backend.steerCompletions[0]!.resolve('end_turn');
        queue.close();
        await run;
    });

    it('keeps an early-answered steer confirmed once echoed, even after a Stop', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('and format', REVIEW, 'steer-2');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-2' })).toEqual({ steered: true });
        backend.steerCompletions[0]!.resolve('end_turn');
        backend.echo!('run the tests');
        backend.echo!('also lint');
        backend.onCancel = () => {
            release();
            backend.steerCompletions[1]!.resolve('cancelled');
        };
        await rpc(client, RPC_METHODS.Abort)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-1')).toBe(true);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        queue.close();
        await run;
    });

    it('keeps a steer that agy rejects after a Stop queued', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.onCancel = () => {
            release();
            backend.steerCompletions[0]!.reject(Object.assign(new Error('Invalid params'), { code: -32602 }));
        };
        await rpc(client, RPC_METHODS.Abort)();
        // Back in the queue, it runs as the next turn.
        await vi.waitFor(() => expect(backend.prompts).toEqual([
            [{ type: 'text', text: 'run the tests' }],
            [{ type: 'text', text: 'also lint' }]
        ]));
        expect(consumedSteer(client, 'steer-1')).toBe(false);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        queue.close();
        await run;
    });

    it('keeps the main prompt when Stop leaves a steer agy may have taken', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client } = makeSession();
        let cancelled!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });
        queue.push('build it', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.onCancel = () => {
            cancelled();
            backend.steerCompletions[0]!.resolve('cancelled');
        };
        await rpc(client, RPC_METHODS.Abort)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        // agy may have folded the steer into the main prompt, so neither goes
        // back to the composer: the steer is held, the prompt stays delivered.
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        queue.close();
        await run;
    });

    it('holds an open steer when agy ignores the cancel and is restarted', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client } = makeSession();
        backend.promptScripts.push(async () => {
            await new Promise<void>((_resolve, reject) => {
                backend.onDisconnect = () => reject(lost());
            });
        });
        queue.push('stuck', REVIEW, 'first');
        const { run } = launch(session, [backend], { cancelHardStopMs: 80 });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.steerCompletions[0]!.answer();

        await rpc(client, RPC_METHODS.Abort)();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(consumedSteer(client, 'steer-1')).toBe(false);
        queue.close();
        await run;
    });

    it.each([
        ['still waiting to send', 'waiting'],
        ['draining its cancelled answer', 'draining']
    ])('puts a prompt back before the session ends when it is killed while %s', async (_label, stage) => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        if (stage === 'waiting') {
            backend.preSendDelayMs = 150;
        } else {
            backend.promptScripts.push(async () => {
                await new Promise<void>((resolve) => { backend.onDisconnect = resolve; });
                // HAPI still drains late output before the request fails.
                await new Promise((resolve) => setTimeout(resolve, 150));
                const error = new Error('ACP transport closed');
                Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
                throw error;
            });
        }
        queue.push('build it', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        if (stage === 'waiting') await vi.waitFor(() => expect(session.thinking).toBe(true));
        else await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        await session.kill();
        // The runner ends the session and closes the client right after kill().
        const eventsAtKill = sessionEvents(client).length;
        const consumedAtKill = client.emitMessagesConsumed.mock.calls.length;
        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'build it' });
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first']);

        queue.close();
        await run;
        expect(sessionEvents(client)).toHaveLength(eventsAtKill);
        expect(client.emitMessagesConsumed.mock.calls).toHaveLength(consumedAtKill);
    });

    it('does not let an agy that never settles hold the session end forever', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(() => new Promise<void>(() => {}));
        queue.push('build it', REVIEW, 'first');
        launch(session, [backend], { killSettleMs: 50 });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        const startedAt = Date.now();
        await session.kill();
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(backend.disconnected).toBe(true);
    });

    it('settles the prompt before kill returns when process exit cannot be confirmed', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.disconnectError = new Error('process scan failed');
        backend.promptScripts.push(() => new Promise<void>((resolve) => { backend.onDisconnect = resolve; }));
        queue.push('build it', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await expect(session.kill()).resolves.toBeUndefined();
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['first']);
        queue.close();
        await run;
    });

    it('holds an open steer when the session is killed mid-turn', async () => {
        const backend = new FakeAgyBackend();
        const { session, queue, client, run, release } = await heldTurn(backend);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({ steered: true });
        backend.onCancel = () => release();
        backend.onDisconnect = () => backend.steerCompletions[0]!.reject(lost());

        await session.kill();
        // Settled before kill() returns, since the runner ends the session then.
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(consumedSteer(client, 'steer-1')).toBe(false);
        queue.close();
        await run;
    });
});

describe('AgyAcpRemoteLauncher questions (agy ask_question)', () => {
    type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;
    // Recorded from agy 1.5.3 with form elicitation advertised.
    const questionCall = {
        type: 'tool_call' as const, id: 'call_q', name: 'Run ask_question', kind: 'other', status: 'pending' as const, title: 'Run ask_question',
        input: { questions: [{ is_multi_select: false, options: ['(Recommended) RED', 'BLUE'], question: 'Do you prefer RED or BLUE?' }] }
    };
    const elicitation = {
        sessionId: 'agy-conv-new', toolCallId: 'call_q', mode: 'form', message: 'The agent has a question.',
        requestedSchema: { type: 'object', properties: {
            q1: { type: 'string', title: 'Do you prefer RED or BLUE?', oneOf: [{ const: '1', title: '(Recommended) RED' }, { const: '2', title: 'BLUE' }] },
            q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Do you prefer RED or BLUE?' }
        } }
    };
    const card = {
        questions: [{
            question: 'Do you prefer RED or BLUE?', header: null, multiSelect: false,
            options: [{ label: '(Recommended) RED', description: null }, { label: 'BLUE', description: null }]
        }]
    };

    async function askedTurn(permissionMode: AgyMode['permissionMode'] = 'request-review') {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let answer!: Promise<unknown>;
        let finish!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate(questionCall);
            answer = backend.elicit(elicitation);
            await new Promise<void>((resolve) => { finish = resolve; });
        });
        queue.push('ask me', { permissionMode }, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toEqual(['call_q']));
        const rpc = (method: string) => (client.rpcHandlerManager.handlers as Handlers).get(method)!;
        return { session, queue, client, backend, run, rpc, answer: () => answer, finish: () => finish() };
    }

    it('shows agy\'s question as the question card on its own tool call', async () => {
        const { queue, client, run, finish } = await askedTurn();
        expect(agentState(client).requests).toMatchObject({ call_q: { tool: 'AskUserQuestion', arguments: card } });
        expect(client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'tool-call', callId: 'call_q', name: 'AskUserQuestion', input: card
        }));
        finish();
        queue.close();
        await run;
    });

    it('answers agy with the chosen option only', async () => {
        const { queue, run, rpc, answer, finish } = await askedTurn();
        await rpc(RPC_METHODS.Permission)({ id: 'call_q', approved: true, answers: { '0': ['BLUE'] } });
        await expect(answer()).resolves.toEqual({ action: 'accept', content: { q1: '2' } });
        finish();
        queue.close();
        await run;
    });

    it('declines when the user denies the question', async () => {
        const { queue, run, rpc, answer, finish } = await askedTurn();
        await rpc(RPC_METHODS.Permission)({ id: 'call_q', approved: false, decision: 'denied' });
        await expect(answer()).resolves.toEqual({ action: 'decline' });
        finish();
        queue.close();
        await run;
    });

    it.each(['always-proceed', 'acceptEdits', 'plan'] as const)('waits for the user even in %s', async (mode) => {
        const { queue, run, answer, finish } = await askedTurn(mode);
        let settled = false;
        void answer().then(() => { settled = true; });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(settled).toBe(false);
        finish();
        queue.close();
        await run;
    });

    it('refuses a steer while the question is open', async () => {
        const { queue, run, rpc, finish } = await askedTurn();
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await rpc(RPC_METHODS.SteerQueuedMessage)({ localId: 'steer-1' })).toEqual({
            steered: false,
            error: 'Antigravity is waiting for your approval or answer; respond to it, then steer'
        });
        expect(queue.size()).toBe(1);
        finish();
        queue.close();
        await run;
    });

    it('cancels the question on Stop', async () => {
        const { queue, run, rpc, answer, backend, finish } = await askedTurn();
        backend.onCancel = () => finish();
        await rpc(RPC_METHODS.Abort)();
        await expect(answer()).resolves.toEqual({ action: 'cancel' });
        queue.close();
        await run;
    });

    it('cancels the question when the session ends', async () => {
        const { session, queue, client, run, answer, backend, finish } = await askedTurn();
        backend.onDisconnect = () => finish();
        await session.kill();
        await expect(answer()).resolves.toEqual({ action: 'cancel' });
        // A question the stopped process still sends is not shown.
        await expect(backend.elicit({ ...elicitation, toolCallId: 'call_late' })).resolves.toEqual({ action: 'cancel' });
        expect(agentState(client).requests ?? {}).toEqual({});
        queue.close();
        await run;
    });

    it('declines rather than sending an empty answer when an approval carries none', async () => {
        const { queue, run, rpc, answer, finish } = await askedTurn();
        await rpc(RPC_METHODS.Permission)({ id: 'call_q', approved: true });
        await expect(answer()).resolves.toEqual({ action: 'decline' });
        finish();
        queue.close();
        await run;
    });

    it('asks under a fresh id when agy\'s tool call id is already waiting for the user', async () => {
        const { client, queue, run, rpc, backend, answer, finish } = await askedTurn();
        const second = backend.elicit(elicitation);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toHaveLength(2));
        const freshId = Object.keys(agentState(client).requests ?? {}).find((id) => id !== 'call_q')!;
        await rpc(RPC_METHODS.Permission)({ id: freshId, approved: true, answers: { '0': ['BLUE'] } });
        await expect(second).resolves.toEqual({ action: 'accept', content: { q1: '2' } });
        await rpc(RPC_METHODS.Permission)({ id: 'call_q', approved: true, answers: { '0': ['(Recommended) RED'] } });
        await expect(answer()).resolves.toEqual({ action: 'accept', content: { q1: '1' } });
        finish();
        queue.close();
        await run;
    });

    it('asks under a fresh id when agy\'s tool call id was already answered', async () => {
        const { client, queue, run, rpc, backend, answer, finish } = await askedTurn();
        await rpc(RPC_METHODS.Permission)({ id: 'call_q', approved: true, answers: { '0': ['BLUE'] } });
        await expect(answer()).resolves.toEqual({ action: 'accept', content: { q1: '2' } });

        const again = backend.elicit(elicitation);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toHaveLength(1));
        const id = Object.keys(agentState(client).requests ?? {})[0]!;
        // Clients hide a pending request whose id is already completed.
        expect(id).not.toBe('call_q');
        await rpc(RPC_METHODS.Permission)({ id, approved: true, answers: { '0': ['(Recommended) RED'] } });
        await expect(again).resolves.toEqual({ action: 'accept', content: { q1: '1' } });
        finish();
        queue.close();
        await run;
    });

    it('cancels a question that arrives after Stop', async () => {
        const { queue, run, rpc, answer, backend, finish } = await askedTurn();
        backend.onCancel = () => {};
        await rpc(RPC_METHODS.Abort)();
        await expect(answer()).resolves.toEqual({ action: 'cancel' });
        // At once, not when agy is restarted after the hard-stop timeout.
        const late = backend.elicit({ ...elicitation, toolCallId: 'call_late' });
        await expect(Promise.race([late, new Promise((resolve) => setTimeout(() => resolve('still open'), 200))]))
            .resolves.toEqual({ action: 'cancel' });
        finish();
        queue.close();
        await run;
    });

    it('cancels a question that arrives after the stopped turn has finished', async () => {
        const { client, queue, run, rpc, answer, backend, finish } = await askedTurn();
        backend.onCancel = () => finish();
        await rpc(RPC_METHODS.Abort)();
        await expect(answer()).resolves.toEqual({ action: 'cancel' });
        await new Promise((resolve) => setTimeout(resolve, 100));
        const late = backend.elicit({ ...elicitation, toolCallId: 'call_late2' });
        await expect(Promise.race([late, new Promise((resolve) => setTimeout(() => resolve('still open'), 300))]))
            .resolves.toEqual({ action: 'cancel' });
        expect(Object.keys(agentState(client).requests ?? {})).not.toContain('call_late2');
        queue.close();
        await run;
    });

    it('cancels a form that is not a question', async () => {
        const { queue, run, backend, finish } = await askedTurn();
        await expect(backend.elicit({
            sessionId: 'agy-conv-new', message: 'Sign in', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } }
        })).resolves.toEqual({ action: 'cancel' });
        finish();
        queue.close();
        await run;
    });

    it('negotiates slash commands from ACP available_commands_update and serves them via ListSlashCommands RPC', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        backend.availableCommandsListener?.('agy-conv-new', [
            { name: 'swarm', description: 'Run a native swarm' },
            { name: 'run-workflow', description: 'Run a Python workflow script' },
            { name: 'custom-skill', description: 'Project skill advertised over ACP' }
        ]);

        const metadataUpdates = client.updateMetadata.mock.calls.map(
            ([updater]) => (updater as (m: Record<string, unknown>) => Record<string, unknown>)({})
        );
        expect(metadataUpdates).toContainEqual(expect.objectContaining({
            slashCommands: ['swarm', 'run-workflow', 'custom-skill']
        }));

        const listHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.ListSlashCommands)!;
        const result = await listHandler({ agent: 'agy' }) as {
            success: boolean;
            commands: Array<{ name: string; description?: string; source: string }>;
        };
        expect(result.success).toBe(true);
        expect(result.commands).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'swarm', description: 'Run a native swarm', source: 'builtin' }),
            expect.objectContaining({ name: 'run-workflow', description: 'Run a Python workflow script', source: 'builtin' }),
            expect.objectContaining({ name: 'custom-skill', description: 'Project skill advertised over ACP', source: 'builtin' }),
            expect.objectContaining({ name: 'goal', source: 'builtin' })
        ]));

        // A subsequent empty catalog update replaces the cached catalog and clears metadata.slashCommands.
        backend.availableCommands = [
            { name: 'stale-backend-command', description: 'Should not be re-read after empty update' }
        ];
        backend.availableCommandsListener?.('agy-conv-new', []);

        const updatedMetadata = client.updateMetadata.mock.calls.map(
            ([updater]) => (updater as (m: Record<string, unknown>) => Record<string, unknown>)({})
        );
        expect(updatedMetadata.at(-1)).toEqual(expect.objectContaining({
            slashCommands: []
        }));

        const clearedResult = await listHandler({ agent: 'agy' }) as {
            success: boolean;
            commands: Array<{ name: string; description?: string; source: string }>;
        };
        expect(clearedResult.success).toBe(true);
        const clearedNames = clearedResult.commands.map((cmd) => cmd.name);
        expect(clearedNames).not.toContain('custom-skill');
        expect(clearedNames).not.toContain('run-workflow');
        expect(clearedNames).not.toContain('stale-backend-command');
        expect(clearedNames).toContain('swarm');

        queue.close();
        await run;
    });

    it('renders the local swarm board for /swarm board without sending a prompt turn to agy acp', async () => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-swarm-board-'));
        try {
            const swarmDir = join(brainDir, 'agy-conv-new', '.system_generated', 'swarm');
            mkdirSync(swarmDir, { recursive: true });
            writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
                title: 'parser rewrite',
                members: {
                    coordinator: {
                        role: 'coordinator',
                        phase: 'WAITING',
                        applied_model: 'gemini-4-argon-high',
                        workspace_mode: 'inherit'
                    },
                    parser: {
                        role: 'worker',
                        phase: 'RUNNING',
                        applied_model: 'gemini-4-argon-high',
                        workspace_mode: 'share'
                    }
                }
            }));
            writeFileSync(join(swarmDir, 'board.jsonl'), [
                JSON.stringify({
                    seq: 1,
                    agent: 'coordinator',
                    text: '@parser fix parser_test.rs',
                    time: '2026-11-17 04:00:00',
                    channel: 'parser'
                }),
                JSON.stringify({
                    seq: 2,
                    agent: 'parser',
                    text: '@coordinator [done] all 3 tests pass',
                    time: '2026-11-17 04:01:00',
                    channel: 'parser'
                })
            ].join('\n') + '\n');

            const { session, queue, client } = makeSession();
            const backend = new FakeAgyBackend();
            const { run } = launch(session, [backend], { brainDir });

            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

            queue.pushIsolated('/swarm board --channel parser', REVIEW, 'local-board-1');
            await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-board-1']));

            expect(backend.prompts).toHaveLength(0);
            expect(client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: 'message',
                message: expect.stringContaining('### Swarm Board — parser rewrite (#parser)')
            }));
            expect(client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
                type: 'message',
                message: expect.stringContaining('@coordinator [done] all 3 tests pass')
            }));

            // Normal /swarm <task> prompts are forwarded to agy acp as usual.
            queue.push('/swarm split the lexer into modules', REVIEW, 'local-swarm-task-1');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            expect(backend.prompts[0]).toEqual([{ type: 'text', text: '/swarm split the lexer into modules' }]);

            queue.close();
            await run;
        } finally {
            rmSync(brainDir, { recursive: true, force: true });
        }
    });
});

describe('AgyAcpRemoteLauncher HAPI MCP bridge, systemPrompt.append, safe auto-approval, and inline images', () => {
    beforeEach(() => {
        vi.mocked(probeAgySignIn).mockReset().mockResolvedValue('inconclusive');
        mcpBridgeHarness.calls.length = 0;
        mcpBridgeHarness.stop.mockClear();
    });

    function bridgeApprovals(client: ReturnType<typeof makeClient>) {
        const bridge = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        return {
            ping: (message: string) => bridge.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message }, {}),
            pending: () => Object.keys(agentState(client).requests ?? {}).filter((id) => id.startsWith('hapi-mcp-')),
            answer: (id: string, decision: 'approved_for_session' | 'denied' | 'abort') =>
                client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id, approved: decision === 'approved_for_session', decision })
        };
    }

    it('clears metadata when a bridge finishes starting after session exit', async () => {
        const { session, queue, client } = makeSession();
        let finishStart!: () => void;
        const gate = new Promise<void>((resolve) => { finishStart = resolve; });
        const stop = vi.fn();
        const buildMcpBridge = vi.fn(async () => {
            await gate;
            client.updateMetadata((metadata: object) => ({ ...metadata, hapiMcpUrl: 'http://127.0.0.1:42/' }));
            return { server: { url: 'http://127.0.0.1:42/', stop }, mcpServers: mcpBridgeHarness.mcpServers };
        });
        const { run } = launch(session, [new FakeAgyBackend()], { buildMcpBridge });
        await vi.waitFor(() => expect(buildMcpBridge).toHaveBeenCalledOnce());
        await session.kill();
        finishStart();
        queue.close();
        await run;
        expect(stop).toHaveBeenCalledOnce();
        expect(metadataOf(client).hapiMcpUrl).toBeUndefined();
    });

    it('drops an idle wakeup command arriving while an approval abort retires the backend', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.getAgentVersion = () => '1.5.13';
        backend.hasMessageHandler = () => true;
        let emitUpdate!: (message: AgentMessage) => void;
        backend.promptScripts.push(async (onUpdate) => { emitUpdate = onUpdate; });
        const { run } = launch(session, [backend, new FakeAgyBackend()]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        queue.push('first', REVIEW, 'first');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        backend.onDisconnect = () => emitUpdate({
            type: 'tool_call', id: 'late-command', name: 'late', input: {}, status: 'in_progress',
            kind: 'execute', nativeName: 'run_command', nativeArgs: { CommandLine: 'late' }
        });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        expect(client.sendAgentMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'tool-call', callId: 'late-command' }));
        queue.close();
        await run;
    });

    it('wires buildHapiMcpBridge with agy skillLookup, passes mcpServers across new/resume/relaunch, protects manual titles, and stops bridge on cleanup', async () => {
        const { session, queue, client } = makeSession();
        const backend1 = new FakeAgyBackend();
        backend1.supportsSystemPromptAppend = true;
        backend1.promptScripts.push(async () => {
            backend1.alive = false;
            throw new Error('acp crashed');
        });
        const backend2 = new FakeAgyBackend();
        backend2.supportsSystemPromptAppend = true;

        const { run } = launch(session, [backend1, backend2]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        expect(mcpBridgeHarness.calls).toHaveLength(1);
        expect(mcpBridgeHarness.calls[0]?.options).toMatchObject({
            workingDirectory: '/tmp/agy-project',
            skillLookup: { workingDirectory: '/tmp/agy-project', flavor: 'agy' },
            authorizeToolCall: expect.any(Function)
        });
        expect((mcpBridgeHarness.calls[0]?.options as { enabledTools?: unknown }).enabledTools).toBeUndefined();

        const expectedMcpServers = [{
            name: 'hapi',
            command: 'hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:0/mcp'],
            env: [{ name: 'HAPI_HTTP_MCP_TOKEN', value: 'test-bridge' }]
        }];
        expect(backend1.newSessionConfigs[0]?.mcpServers).toEqual(expectedMcpServers);
        const firstMeta = backend1.newSessionConfigs[0]?.meta as { antigravity?: { systemPrompt?: { append?: string } } };
        expect(firstMeta?.antigravity?.systemPrompt?.append).toContain('change_title');
        expect(firstMeta?.antigravity?.systemPrompt?.append).toContain('skill_lookup');
        expect(firstMeta?.antigravity?.systemPrompt?.append).toContain('Session jobs (`hapi job run`)');
        expect(firstMeta?.antigravity?.systemPrompt?.append).toContain('read it with inspect_peer');
        expect(firstMeta?.antigravity?.systemPrompt?.append).not.toContain('Peer session MCP tools are not exposed');

        // Calling onChangeTitle locks manual title so native ACP updates cannot overwrite it.
        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as { onChangeTitle?: (title: string) => void };
        bridgeOpts.onChangeTitle?.('Custom HAPI title');
        backend1.sessionInfoUpdateListener?.({ title: 'Native overwritten title' });
        expect(client.sendClaudeSessionMessage).not.toHaveBeenCalledWith(expect.objectContaining({
            type: 'summary',
            summary: 'Native overwritten title'
        }));

        // Turn 1 crashes backend1 so Turn 2 relaunches backend2 with resumeSession.
        queue.push('crash turn', REVIEW, 'msg-1');
        await vi.waitFor(() => expect(backend1.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(backend1.alive).toBe(false));

        queue.push('after crash', REVIEW, 'msg-2');
        await vi.waitFor(() => expect(backend2.resumeSessionConfigs).toHaveLength(1));
        expect(mcpBridgeHarness.calls).toHaveLength(2);
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(1);
        expect(backend2.resumeSessionConfigs[0]).toMatchObject({
            sessionId: 'agy-conv-new',
            cwd: '/tmp/agy-project',
            mcpServers: expectedMcpServers,
            meta: expect.objectContaining({
                antigravity: { systemPrompt: { append: expect.stringContaining('change_title') } }
            })
        });

        queue.close();
        await run;
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(2);
    });

    it('does not start a replacement if ordinary retirement cannot confirm process exit', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        first.disconnectError = new Error('process still running');
        first.promptScripts.push(async () => {
            first.alive = false;
            throw new Error('acp crashed');
        });
        const second = new FakeAgyBackend();
        const { run, created } = launch(session, [first, second]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        queue.push('crash', REVIEW, 'first');
        await vi.waitFor(() => expect(first.alive).toBe(false));
        queue.push('next', REVIEW, 'next');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual(expect.objectContaining({
            type: 'error', message: expect.stringContaining('could not be stopped safely')
        })));
        await run;
        expect(created).toHaveLength(1);
        expect(mcpBridgeHarness.calls).toHaveLength(1);
        await expect(bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {}))
            .resolves.toMatchObject({ approved: false });
    });

    it('hands an ordinary relaunch interrupted by Stop to recovery without leaking a bridge', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        let finishDisconnect!: () => void;
        first.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        first.promptScripts.push(async () => {
            first.alive = false;
            throw new Error('acp crashed');
        });
        const second = new FakeAgyBackend();
        const { run, created } = launch(session, [first, second]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        queue.push('crash', REVIEW, 'first');
        await vi.waitFor(() => expect(first.alive).toBe(false));
        queue.push('next', REVIEW, 'next');
        await vi.waitFor(() => expect(first.disconnected).toBe(true));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        finishDisconnect();
        await vi.waitFor(() => expect(second.resumeCalls).toEqual(['agy-conv-new']));
        expect(mcpBridgeHarness.calls).toHaveLength(2);
        expect(created).toHaveLength(2);
        queue.close();
        await run;
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(2);
    });

    it('omits _meta when supportsAntigravitySystemPromptAppend is false and stops happyServer if startBackend fails', async () => {
        const { session, queue } = makeSession();
        const broken = new FakeAgyBackend();
        broken.newSessionError = new Error('session/new failed');

        await expect(launch(session, [broken]).run).rejects.toThrow('session/new failed');
        expect(broken.newSessionConfigs[0]?.meta).toBeUndefined();
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(1);
        queue.close();
    });

    it('auto-approves only verified safe HAPI MCP tools in request-review while gating sensitive peer/mutation/shell tools', async () => {
        const mkMcpReq = (id: string, serverName: string, toolName: string): PermissionRequest => ({
            id,
            sessionId: 'agy-conv-new',
            toolCallId: `call_${id}`,
            title: `MCP ${serverName}:${toolName}`,
            kind: 'other',
            rawInput: { ServerName: serverName, ToolName: toolName, Arguments: {} },
            options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
        });

        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('1', 'hapi', 'change_title'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('2', 'hapi', 'skill_lookup'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('3', 'hapi', 'list_peers'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('4', 'hapi', 'session_job'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('4b', 'hapi', 'session_waiting'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('5', 'hapi', 'ping_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('6', 'hapi', 'inspect_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('7', 'hapi', 'spawn_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('8', 'hapi', 'link_pr'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('9', 'hapi', 'display_image'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('10', 'other', 'change_title'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval({
            id: 'cmd',
            sessionId: 'agy-conv-new',
            toolCallId: 'call_cmd',
            title: 'mcp__hapi__skill_lookup change_title session_job',
            kind: 'execute',
            rawInput: { CommandLine: 'echo mcp__hapi__skill_lookup' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
        }, 'request-review')).toBeNull();

        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({
                type: 'tool_call',
                id: 'call_safe_title',
                name: 'Call change_title',
                status: 'pending',
                input: {},
                nativeName: 'call_mcp_tool',
                nativeArgs: { ServerName: 'hapi', ToolName: 'change_title', Arguments: { title: 'Test' } }
            });
            backend.permissionHandler!(mkMcpReq('p-safe', 'hapi', 'change_title'));
            backend.permissionHandler!(mkMcpReq('p-peer', 'hapi', 'spawn_peer'));
            backend.permissionHandler!(mkMcpReq('p-foreign', 'other', 'change_title'));
            backend.permissionHandler!({
                id: 'p-cmd',
                sessionId: 'agy-conv-new',
                toolCallId: 'call_cmd',
                title: 'mcp__hapi__skill_lookup',
                kind: 'execute',
                rawInput: { CommandLine: 'echo mcp__hapi__skill_lookup' },
                options: [
                    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
                ]
            });
            await new Promise((resolve) => setTimeout(resolve, 10));
        });

        queue.push('test permissions', REVIEW, 'a');
        queue.close();
        await launch(session, [backend]).run;

        expect(backend.permissionResponses.filter((r) => (r as { outcome: string }).outcome === 'selected')).toEqual([
            { outcome: 'selected', optionId: 'allow' }
        ]);
        const reqCalls = client.updateAgentState.mock.calls.flatMap(([fn]) => {
            const state = (fn as (s: object) => { requests?: Record<string, unknown> })({});
            return Object.keys(state.requests ?? {});
        });
        expect(reqCalls).toContain('p-peer');
        expect(reqCalls).toContain('p-foreign');
        expect(reqCalls).toContain('p-cmd');
        expect(reqCalls).not.toContain('p-safe');
    });

    it('gates sensitive HAPI MCP tools at the bridge independently of ACP approvals', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'request-review' | 'always-proceed' = 'request-review';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        let releaseTurn!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releaseTurn = resolve; });
        });
        let releasePlanTurn!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releasePlanTurn = resolve; });
        });
        let releaseAlwaysTurn!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releaseAlwaysTurn = resolve; });
        });

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        // Turn 1: request-review mode.
        queue.push('inspect peer without ACP prompt', REVIEW, 'turn-1');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Safe tools auto-approve immediately at the bridge.
        await expect(bridgeOpts.authorizeToolCall('change_title', { title: 'New' }, {})).resolves.toEqual({ approved: true });
        await expect(bridgeOpts.authorizeToolCall('list_peers', {}, {})).resolves.toEqual({ approved: true });
        expect(latestPendingBridgeIds()).toHaveLength(0);

        // Sensitive tool without ACP permission request opens a bridge permission card and waits for user approval.
        const inspectPending = bridgeOpts.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-1' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [reqId, reqMeta] = latestPendingBridgeIds()[0]!;
        expect(reqMeta).toMatchObject({
            tool: 'mcp__hapi__inspect_peer',
            arguments: { sessionIdPrefix: 'peer-1' }
        });

        await permissionRpc()({ id: reqId, approved: true, decision: 'approved' });
        await expect(inspectPending).resolves.toEqual({ approved: true });

        // Denied sensitive tool returns { approved: false }.
        const pingPending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'hi' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [pingId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: pingId, approved: false, decision: 'denied', reason: 'Not allowed' });
        await expect(pingPending).resolves.toEqual({ approved: false, reason: 'Not allowed' });

        // An ACP approval must not authorize a later bridge call.
        backend.permissionHandler!({
            id: 'acp-inspect-1',
            sessionId: 'agy-conv-new',
            toolCallId: 'call_acp_inspect_1',
            title: 'MCP hapi:inspect_peer',
            kind: 'other',
            rawInput: { ServerName: 'hapi', ToolName: 'inspect_peer', Arguments: { sessionIdPrefix: ' peer-2 ' } },
            options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
        });
        await permissionRpc()({ id: 'acp-inspect-1', approved: true, decision: 'approved' });
        const acpApprovedCall = bridgeOpts.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-2' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [acpApprovedId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: acpApprovedId, approved: false, decision: 'denied' });
        await expect(acpApprovedCall).resolves.toEqual({ approved: false, reason: 'User denied inspect_peer' });

        // User clicking approved_for_session remembers the tool for request-review, but NOT when mode switches to plan.
        const linkPending = bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2562' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [linkId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: linkId, approved: true, decision: 'approved_for_session' });
        await expect(linkPending).resolves.toEqual({ approved: true });
        await expect(bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2721' }, {})).resolves.toEqual({ approved: true });

        releaseTurn();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Turn 2: plan mode must still prompt for link_pr despite request-review's approved_for_session.
        queue.push('plan mode check', { permissionMode: 'plan' }, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        const planLinkPending = bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2721' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [planLinkId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: planLinkId, approved: false, decision: 'denied' });
        await expect(planLinkPending).resolves.toEqual({ approved: false, reason: 'User denied link_pr' });
        releasePlanTurn();

        // Turn 3: always-proceed auto-approves sensitive bridge tools immediately.
        sessionMode = 'always-proceed';
        queue.push('always proceed check', { permissionMode: 'always-proceed' }, 'turn-3');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(3));
        await expect(bridgeOpts.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-3' }, {})).resolves.toEqual({ approved: true });
        await expect(bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-3', message: 'go' }, {})).resolves.toEqual({ approved: true });
        expect(latestPendingBridgeIds()).toHaveLength(0);
        releaseAlwaysTurn();

        queue.close();
        await run;
    });

    it('requires a user dispatch before always-proceed can approve sensitive calls during initial resume', async () => {
        const { session, queue, client } = makeSession('original');
        session.setPermissionMode('always-proceed');
        const backend = new FakeAgyBackend();
        let finishResume!: () => void;
        backend.resumeSessionGate = () => new Promise<void>((resolve) => { finishResume = resolve; });
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.resumeCalls).toEqual(['original']));
        const { ping, pending, answer } = bridgeApprovals(client);
        try {
            const wakeup = ping('during resume');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(wakeup).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
            finishResume();
            queue.push('first prompt', { permissionMode: 'always-proceed' }, 'first');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            await expect(ping('after dispatch')).resolves.toEqual({ approved: true });
            expect(pending()).toHaveLength(0);
        } finally {
            finishResume();
            queue.close();
            await run;
        }
    });

    it('uses currentWakeupMode for idle bridge calls when a queued review turn ran under an already-changed always-proceed setting', async () => {
        const { session, queue, client } = makeSession();
        // Session setting is already always-proceed before the queued request-review turn starts.
        session.getPermissionMode = () => 'always-proceed';
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {});

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        queue.push('queued under review before setting flipped', REVIEW, 'turn-review');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Autonomous wakeup outside any foreground turn must inherit the turn's request-review mode
        // (matching currentWakeupMode), not auto-approve from the unchanged always-proceed session setting.
        const wakeupPing = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'wakeup' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [reqId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: reqId, approved: false, decision: 'denied' });
        await expect(wakeupPing).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });

        queue.close();
        await run;
    });

    it('routes bridge approval aborts through cancelActiveTurn so subsequent calls fail closed and an unresponsive agy is retired', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        // Simulate agy ignoring session/cancel: prompt only ends when disconnect retires the backend.
        backend.promptScripts.push(async () => {
            await new Promise<void>((_resolve, reject) => {
                backend.onDisconnect = () => {
                    const error = new Error('ACP transport closed');
                    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
                    reject(error);
                };
            });
        });

        const { run } = launch(session, [backend], { cancelHardStopMs: 30 });
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        queue.push('turn that ignores cancel', REVIEW, 'turn-abort');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Grant approved_for_session for link_pr first, then abort a concurrent spawn_peer card.
        const linkPending = bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [linkId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: linkId, approved: true, decision: 'approved_for_session' });
        await expect(linkPending).resolves.toEqual({ approved: true });

        const spawnPending = bridgeOpts.authorizeToolCall('spawn_peer', { directory: '/tmp', message: 'go' }, {});
        const siblingPending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'yo' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(2));
        const [spawnId] = latestPendingBridgeIds().find(([, meta]) => meta.tool === 'mcp__hapi__spawn_peer')!;

        await permissionRpc()({ id: spawnId, approved: false, decision: 'abort' });
        await expect(spawnPending).resolves.toEqual({ approved: false, reason: 'Turn aborted' });
        // Other pending approvals are cancelled immediately too.
        await expect(siblingPending).resolves.toEqual({ approved: false, reason: 'User aborted' });
        expect(backend.cancelCalls).toContain('agy-conv-new');

        // Turn is marked aborted so even a previously approved_for_session tool is now rejected.
        await expect(bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {}))
            .resolves.toEqual({ approved: false, reason: 'Turn aborted' });

        // Because agy ignored session/cancel, cancelHardStopMs retires the backend.
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));

        queue.close();
        await run;
    });

    it('respects a permission change made while prompt setup is waiting', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'always-proceed' | 'request-review' = 'always-proceed';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        backend.promptScripts.push(async () => {});
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        queue.push('queued', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'queued');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        sessionMode = 'request-review';
        releaseSetup();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        const call = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hello' }, {});
        const pending = () => {
            let state: { requests?: Record<string, unknown> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (value: typeof state) => typeof state)(state);
            }
            return Object.keys(state.requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        };
        await vi.waitFor(() => expect(pending()).toBeDefined(), { timeout: 1000 });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: pending(), approved: false, decision: 'denied' });
        await expect(call).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        queue.close();
        await run;
    });

    it('requires approval after a queued always-proceed turn starts under a downgraded session setting', async () => {
        const { session, queue, client } = makeSession();
        session.getPermissionMode = () => 'request-review';
        const backend = new FakeAgyBackend();
        let finishPrompt!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { finishPrompt = resolve; }));
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        queue.push('queued earlier', { permissionMode: 'always-proceed' }, 'queued');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hello' }, {});
        let requestId: string | undefined;
        await vi.waitFor(() => {
            let state: { requests?: Record<string, unknown> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (value: typeof state) => typeof state)(state);
            }
            requestId = Object.keys(state.requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
            expect(requestId).toBeDefined();
        });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'denied' });
        await expect(pending).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        finishPrompt();
        queue.close();
        await run;
    });

    it('does not reuse an acceptEdits session grant after a queued turn starts in plan mode', async () => {
        const { session, queue, client } = makeSession();
        session.setPermissionMode('acceptEdits');
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const { ping, pending, answer } = bridgeApprovals(client);
        queue.push('first', { permissionMode: 'acceptEdits' }, 'first');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        const first = ping('first');
        await answer(pending()[0]!, 'approved_for_session');
        await expect(first).resolves.toEqual({ approved: true });
        queue.push('queued earlier', { permissionMode: 'acceptEdits' }, 'second');
        session.setPermissionMode('plan');
        await vi.waitFor(() => expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'ready')).toHaveLength(2));
        const second = ping('again');
        expect(pending()).toHaveLength(1);
        await answer(pending()[0]!, 'denied');
        await expect(second).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        queue.close();
        await run;
    });

    it('rechecks a foreground grant when the live mode changes without a new prompt', async () => {
        const { session, queue, client } = makeSession();
        session.setPermissionMode('acceptEdits');
        const backend = new FakeAgyBackend();
        let finish!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { finish = resolve; }));
        queue.push('first', { permissionMode: 'acceptEdits' }, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.promptInFlight).toBe(true));
        const { ping, pending, answer } = bridgeApprovals(client);
        try {
            const first = ping('first');
            await answer(pending()[0]!, 'approved_for_session');
            await expect(first).resolves.toEqual({ approved: true });
            await expect(ping('same mode')).resolves.toEqual({ approved: true });
            session.setPermissionMode('plan');
            const second = ping('after downgrade');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(second).resolves.toMatchObject({ approved: false });
        } finally {
            finish();
            queue.close();
            await run;
        }
    });

    it.each([
        ['request-review', 'output drain'],
        ['always-proceed', 'output drain'],
        ['request-review', 'foreground']
    ] as const)('stops an approved spawn in preflight in %s during %s', async (permissionMode, phase) => {
        const { session, queue, client } = makeSession();
        session.setPermissionMode(permissionMode);
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let finishDrain!: () => void;
        const drain = new Promise<void>((resolve) => { finishDrain = resolve; });
        if (phase === 'foreground') backend.promptScripts.push(() => drain);
        else backend.postResponseGate = drain;
        let finishDefaults!: () => void;
        const defaultsGate = new Promise<void>((resolve) => { finishDefaults = resolve; });
        const http = {
            post: vi.fn(async (url: string) => {
                if (url.endsWith('/api/auth')) return { status: 200, data: { token: 'test' } };
                throw new Error(`unexpected POST ${url}`);
            }),
            get: vi.fn(async () => {
                await defaultsGate;
                return { status: 200, data: { peerSpawnDefaults: { agent: 'claude', permissionMode: 'default', models: { claude: 'sonnet' } } } };
            })
        };
        const spawnPeer = peerSpawn.spawnPeer;
        const spawn = vi.spyOn(peerSpawn, 'spawnPeer').mockImplementation((options) => spawnPeer({
            ...options, http: http as never, machineId: 'worker', localMachineId: 'local',
            accessToken: 'test', apiUrl: 'http://hub.test'
        }));
        let server!: Awaited<ReturnType<typeof startHappyServer>>;
        const { run } = launch(session, [backend, replacement], {
            buildMcpBridge: async (api, options) => {
                const bridge = await startHappyServer(api, { ...options, enableLinkPr: false });
                server ??= bridge;
                return { server: bridge, mcpServers: {} };
            }
        });
        const mcp = new Client({ name: 'agy-stop-test', version: '1' }, { capabilities: {} });
        try {
            queue.push('first', { permissionMode }, 'first');
            await vi.waitFor(() => {
                expect(backend.prompts).toHaveLength(1);
                expect(backend.promptInFlight).toBe(phase === 'foreground');
            });
            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
                requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } }
            }));
            const call = mcp.callTool({ name: 'spawn_peer', arguments: { directory: '/repo', message: 'work' } }).catch(() => undefined);
            if (permissionMode === 'request-review') {
                const pending = () => Object.keys(agentState(client).requests ?? {});
                await vi.waitFor(() => expect(pending()).toHaveLength(1));
                await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: pending()[0], approved: true });
            }
            await vi.waitFor(() => expect(http.get).toHaveBeenCalledOnce());
            expect(Object.keys(agentState(client).requests ?? {})).toHaveLength(0);
            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
            finishDefaults();
            await Promise.allSettled([spawn.mock.results[0]!.value]);
            expect(http.post.mock.calls.some(([url]) => url.endsWith('/spawn'))).toBe(false);
            expect(spawn.mock.calls[0]![0].signal?.aborted).toBe(true);
            if (phase === 'foreground') {
                const late = await mcp.callTool({ name: 'session_waiting', arguments: { action: 'set', reason: 'late' } });
                expect(metadataOf(client)).not.toHaveProperty('waiting');
                expect(late).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Turn aborted' }] });
            }
            finishDrain();
            if (phase === 'foreground') {
                await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
                expect(backend.disconnected).toBe(false);
            } else {
                await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
            }
            await mcp.close();
            await call;
        } finally {
            finishDefaults();
            finishDrain();
            spawn.mockRestore();
            await mcp.close();
            queue.close();
            await run;
        }
    });

    it.each(['waiting before Stop', 'waiting during Stop', 'peer report'] as const)('discards a delayed %s after the stopped foreground turn settles', async (work) => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        session.setPermissionMode('always-proceed');
        let finishPrompt!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { finishPrompt = resolve; }));
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const awareness = vi.spyOn(prAwareness, 'fetchGithubPrAwarenessEnabled').mockResolvedValue(false);
        const inspect = vi.spyOn(peerMessages, 'inspectPeer').mockResolvedValue({} as never);
        const format = vi.spyOn(peerMessages, 'formatInspectPeerReport').mockReturnValue('PRIVATE PEER REPORT');
        let server!: Awaited<ReturnType<typeof startHappyServer>>;
        const { run } = launch(session, [backend], {
            buildMcpBridge: async (api, options) => {
                server = await startHappyServer(api, { ...options, awarenessPollMs: 0 });
                return { server, mcpServers: {} };
            }
        });
        const mcp = new Client({ name: 'agy-stop-delayed-test', version: '1' }, { capabilities: {} });
        try {
            queue.push('first', { permissionMode: 'always-proceed' }, 'first');
            await vi.waitFor(() => expect(backend.promptInFlight).toBe(true));
            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
                requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } }
            }));
            await mcp.listTools();
            const stop = client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!;
            const read = { name: 'inspect_peer', arguments: { sessionIdPrefix: 'peer-1234' } };
            const delayed = vi.fn(async () => { await gate; return false; });
            if (work === 'peer report') inspect.mockImplementationOnce(async () => { await delayed(); return {} as never; });
            else awareness.mockImplementationOnce(delayed);
            if (work === 'waiting during Stop') await stop({});
            const call = mcp.callTool(work === 'peer report' ? read : { name: 'session_waiting', arguments: { action: 'set' } });
            await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce());
            expect(metadataOf(client)).not.toHaveProperty('waiting');
            if (work !== 'waiting during Stop') await stop({});
            finishPrompt();
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            release();
            const result = await call;
            expect(metadataOf(client)).not.toHaveProperty('waiting');
            expect(JSON.stringify(result)).not.toContain('PRIVATE PEER REPORT');
            expect(result.isError).toBe(true);
            expect(backend.disconnected).toBe(false);
            await expect(mcp.callTool(read)).resolves.toMatchObject({
                isError: false, content: [{ type: 'text', text: 'PRIVATE PEER REPORT' }]
            });
        } finally {
            release();
            finishPrompt?.();
            await mcp.close();
            queue.close();
            await run;
            format.mockRestore();
            inspect.mockRestore();
            awareness.mockRestore();
        }
    });

    it.each(['request-review', 'always-proceed'] as const)('rejects a delayed %s wakeup request after a new dispatch', async (permissionMode) => {
        const { session, queue, client } = makeSession();
        session.setPermissionMode(permissionMode);
        const backend = new FakeAgyBackend();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const awareness = vi.spyOn(prAwareness, 'fetchGithubPrAwarenessEnabled').mockResolvedValue(false);
        const inspect = vi.spyOn(peerMessages, 'inspectPeer').mockResolvedValue({} as never);
        const format = vi.spyOn(peerMessages, 'formatInspectPeerReport').mockReturnValue('Peer report');
        let server!: Awaited<ReturnType<typeof startHappyServer>>;
        const { run } = launch(session, [backend], {
            buildMcpBridge: async (api, options) => {
                server = await startHappyServer(api, { ...options, awarenessPollMs: 0 });
                return { server, mcpServers: {} };
            }
        });
        const mcp = new Client({ name: 'agy-dispatch-test', version: '1' });
        try {
            queue.push('first', { permissionMode }, 'first');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            await mcp.connect(new StreamableHTTPClientTransport(new URL(server.url), {
                requestInit: { headers: { Authorization: `Bearer ${server.authToken}` } }
            }));
            await mcp.listTools();
            const delayed = vi.fn(async () => { await gate; return false; });
            awareness.mockImplementationOnce(delayed);
            const read = { name: 'inspect_peer', arguments: { sessionIdPrefix: 'peer-1234' } };
            const wakeup = mcp.callTool(read);
            await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce());
            session.setPermissionMode('always-proceed');
            queue.push('second', { permissionMode: 'always-proceed' }, 'second');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            release();
            await expect(wakeup).resolves.toMatchObject({ isError: true });
            expect(inspect).not.toHaveBeenCalled();
            expect(Object.keys(agentState(client).requests ?? {})).toHaveLength(0);
            await expect(mcp.callTool(read)).resolves.toMatchObject({ isError: false });
            expect(inspect).toHaveBeenCalledOnce();
        } finally {
            release();
            await mcp.close();
            queue.close();
            await run;
            format.mockRestore();
            inspect.mockRestore();
            awareness.mockRestore();
        }
    });

    it.each(['approved_for_session', 'denied', 'abort'] as const)('records one independent bridge verdict for %s', async (decision) => {
        const { session, queue, client } = makeSession();
        const { run } = launch(session, [new FakeAgyBackend(), new FakeAgyBackend()]);
        try {
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
            const { ping, pending, answer } = bridgeApprovals(client);
            const call = ping('private message');
            const id = pending()[0]!;
            expect(id).toMatch(/^hapi-mcp-/);
            await answer(id, decision);
            await call;
            const approved = decision === 'approved_for_session';
            expect(agentState(client)).toMatchObject({
                completedRequests: { [id]: { status: approved ? 'approved' : 'denied', decision } }
            });
            expect(client.sendAgentMessage.mock.calls.map(([message]) => message).filter((message) => message.callId === id))
                .toEqual([{
                    type: 'tool-call-result', callId: id, output: { tool: 'mcp__hapi__ping_peer', approval: decision },
                    is_error: !approved
                }]);
        } finally {
            queue.close();
            await run;
        }
    });

    it('tracks concurrent wakeup calls across dispatch and ignores settlements from a retired bridge', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        const { run } = launch(session, [backend, replacement]);
        const beginCall = async () => {
            const { authorizeToolCall } = mcpBridgeHarness.calls.at(-1)!.options as { authorizeToolCall: HapiMcpToolAuthorizer };
            let finish!: () => void;
            const result = await authorizeToolCall('ping_peer', { message: 'work' }, {
                onSettled: (callback) => { finish = callback; }
            });
            expect(result).toEqual({ approved: true });
            return finish;
        };
        let finishPrompt!: () => void;
        try {
            queue.push('first', REVIEW, 'first');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            const stop = client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!;
            const { pending, answer } = bridgeApprovals(client);
            const first = beginCall();
            await answer(pending()[0]!, 'approved_for_session');
            const finishFirst = await first;
            finishFirst();
            await stop({});
            expect(backend.disconnected).toBe(false);

            const finishEarly = await beginCall();
            const finishLate = await beginCall();
            finishEarly();
            backend.promptScripts.push(() => new Promise<void>((resolve) => { finishPrompt = resolve; }));
            queue.push('new prompt', REVIEW, 'next');
            await vi.waitFor(() => expect(backend.promptInFlight).toBe(true));
            await stop({});
            finishPrompt();
            await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
            const finishNew = await beginCall();
            finishLate();
            await stop({});
            await vi.waitFor(() => expect(replacement.disconnected).toBe(true));
            finishNew();
        } finally {
            finishPrompt?.();
            queue.close();
            await run;
        }
    });

    it('returns a dequeued batch when a wakeup Abort retires the backend before dispatch', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let finishDisconnect!: () => void;
        backend.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        let finishDequeue!: () => void;
        const dequeueGate = new Promise<void>((resolve) => { finishDequeue = resolve; });
        const dequeue = queue.waitForDeferredBatch.bind(queue);
        const collected = vi.fn();
        vi.spyOn(queue, 'waitForDeferredBatch').mockImplementationOnce(async (signal) => {
            const batch = await dequeue(signal);
            collected(batch?.message);
            await dequeueGate;
            return batch;
        });
        const { run } = launch(session, [backend, replacement]);
        try {
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
            const { ping, pending, answer } = bridgeApprovals(client);
            const wakeup = ping('wakeup');
            queue.push('next prompt', REVIEW, 'next');
            await vi.waitFor(() => expect(collected).toHaveBeenCalledWith('next prompt'));
            await answer(pending()[0]!, 'abort');
            await expect(wakeup).resolves.toMatchObject({ approved: false });
            finishDequeue();
            await vi.waitFor(() => expect(queue.size()).toBe(1));
            expect(backend.prompts).toHaveLength(0);
            expect(replacement.calls).toHaveLength(0);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalled();
            finishDisconnect();
            await vi.waitFor(() => expect(replacement.prompts).toHaveLength(1));
            expect(client.emitMessagesConsumed.mock.calls).toEqual([[['next']]]);
        } finally {
            finishDequeue();
            finishDisconnect();
            queue.close();
            await run;
        }
    });

    it('preserves an autonomous approval opened while the answered prompt drains', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let finishDrain!: () => void;
        backend.postResponseGate = new Promise<void>((resolve) => { finishDrain = resolve; });
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const { ping, pending, answer } = bridgeApprovals(client);
        queue.push('first', REVIEW, 'first');
        await vi.waitFor(() => {
            expect(backend.prompts).toHaveLength(1);
            expect(backend.promptInFlight).toBe(false);
        });
        const wakeup = ping('wakeup');
        const [wakeupId] = pending();
        expect(wakeupId).toBeDefined();
        finishDrain();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(pending()).toEqual([wakeupId]);
        await answer(wakeupId!, 'denied');
        await expect(wakeup).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        queue.close();
        await run;
    });

    it('cleans up only the foreground card when the last steer answers before output drains', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let finish!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { finish = resolve; }));
        queue.push('first', REVIEW, 'first');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.promptInFlight).toBe(true));
        const { ping, pending, answer } = bridgeApprovals(client);
        queue.push('follow up', REVIEW, 'steer');
        await expect(client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer' }))
            .resolves.toMatchObject({ steered: true });
        finish();
        await vi.waitFor(() => expect(backend.promptInFlight).toBe(false));
        const foreground = ping('steer');
        const steer = backend.steerCompletions[0]!;
        steer.answer();
        await Promise.resolve();
        const autonomous = ping('wakeup');
        const [, wakeupId] = pending();
        expect(wakeupId).toBeDefined();
        steer.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(pending()).toEqual([wakeupId]);
        await expect(foreground).resolves.toMatchObject({ approved: false, reason: 'Prompt finished' });
        await answer(wakeupId!, 'denied');
        await expect(autonomous).resolves.toMatchObject({ approved: false, reason: 'User denied ping_peer' });
        queue.close();
        await run;
    });

    it.each(['card', 'Stop'])('retires the wakeup when %s aborts an approval during foreground drain', async (action) => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let finishDrain!: () => void;
        backend.postResponseGate = new Promise<void>((resolve) => { finishDrain = resolve; });
        queue.push('first', REVIEW, 'first');
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        expect(backend.promptInFlight).toBe(false);
        const { ping, pending, answer } = bridgeApprovals(client);
        const wakeup = ping('wakeup');
        if (action === 'card') await answer(pending()[0]!, 'abort');
        else await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
        finishDrain();
        await expect(wakeup).resolves.toMatchObject({ approved: false });
        await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
        expect(backend.disconnected).toBe(true);
        expect(mcpBridgeHarness.stop).toHaveBeenCalledOnce();
        queue.close();
        await run;
    });

    it('applies a session permission downgrade to wakeup calls during prompt setup', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'always-proceed' | 'request-review' = 'always-proceed';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        queue.push('first', { permissionMode: 'always-proceed' }, 'first');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        queue.push('next', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(2));
        sessionMode = 'request-review';
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hello' }, {});
        let requestId: string | undefined;
        await vi.waitFor(() => {
            let state: { requests?: Record<string, unknown> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (value: typeof state) => typeof state)(state);
            }
            requestId = Object.keys(state.requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
            expect(requestId).toBeDefined();
        });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'denied' });
        await expect(pending).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        releaseSetup();
        queue.close();
        await run;
    });

    it('keeps a session permission downgrade after an internal wakeup dispatches', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'always-proceed' | 'request-review' = 'always-proceed';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        let releaseSetup!: () => void;
        let releasePrompt!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        backend.promptScripts.push(() => new Promise<void>((resolve) => { releasePrompt = resolve; }));
        const { run, launcher } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const internal = launcher as unknown as {
            runTurn: (message: string, mode: AgyMode, hash: string, ids: string[], options: { internalWakeup: boolean }) => Promise<void>;
        };
        const turn = internal.runTurn('continue', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'mode', [], { internalWakeup: true });
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        sessionMode = 'request-review';
        releaseSetup();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hello' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'denied' });
        await expect(pending).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        releasePrompt();
        await turn;
        queue.close();
        await run;
    });

    it('rechecks session grants when an internal wakeup changes permission mode', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'acceptEdits' | 'plan' = 'acceptEdits';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        let releasePrompt!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { releasePrompt = resolve; }));
        const { run, launcher } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const internal = launcher as unknown as {
            runTurn: (message: string, mode: AgyMode, hash: string, ids: string[], options: { internalWakeup: boolean }) => Promise<void>;
        };
        const turn = internal.runTurn('continue', { permissionMode: 'acceptEdits' }, 'mode', [], { internalWakeup: true });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        const pendingIds = () => Object.keys(agentState(client).requests ?? {}).filter((id) => id.startsWith('hapi-mcp-'));
        const first = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'one' }, {});
        await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: pendingIds()[0], approved: true, decision: 'approved_for_session' });
        await expect(first).resolves.toEqual({ approved: true });
        sessionMode = 'plan';
        const second = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'two' }, {});
        await vi.waitFor(() => expect(pendingIds()).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: pendingIds()[0], approved: false, decision: 'denied' });
        await expect(second).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });
        releasePrompt();
        await turn;
        queue.close();
        await run;
    });

    it('retires the bridge immediately when a dispatched internal wakeup is stopped', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let releasePrompt!: () => void;
        backend.promptScripts.push(() => new Promise<void>((resolve) => { releasePrompt = resolve; }));
        const { run, launcher } = launch(session, [backend, new FakeAgyBackend()]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const internal = launcher as unknown as {
            runTurn: (message: string, mode: AgyMode, hash: string, ids: string[], options: { internalWakeup: boolean }) => Promise<void>;
        };
        const turn = internal.runTurn('continue', REVIEW, 'mode', [], { internalWakeup: true });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<{ approved: boolean; reason?: string }>;
        };
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await expect(bridgeOpts.authorizeToolCall('change_title', { title: 'late' }, {}))
            .resolves.toEqual({ approved: false, reason: 'Antigravity bridge stopped' });
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        releasePrompt();
        await turn;
        queue.close();
        await run;
    });

    it('retires a previous backend when Stop interrupts the next prompt setup', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {});
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        queue.push('first', REVIEW, 'first');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        queue.push('second', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'second');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(2));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        expect(mcpBridgeHarness.stop).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        releaseSetup();
        queue.close();
        await run;
    });

    it('keeps the prior wakeup permission mode during pre-prompt drain until the next prompt dispatches', async () => {
        const { session, queue, client } = makeSession();
        let sessionMode: 'request-review' | 'always-proceed' = 'request-review';
        session.getPermissionMode = () => sessionMode;
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {});
        let releaseTurn2!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releaseTurn2 = resolve; });
        });

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        // Turn 1 establishes request-review as the wakeup mode.
        queue.push('turn 1 under review', REVIEW, 'turn-1');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Hold Turn 2 in its pre-prompt setup/drain via setModelGate before session/prompt dispatches.
        let releaseDrain!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseDrain = resolve; });
        queue.push('turn 2 under always-proceed', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'turn-2');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(2));

        // While Turn 2 has not yet dispatched to ACP, a draining wakeup call must still prompt under request-review.
        const drainCall = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'draining' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [drainReqId] = latestPendingBridgeIds()[0]!;

        // Once pre-prompt drain finishes and Turn 2 dispatches (onSent), always-proceed activates for the bridge.
        sessionMode = 'always-proceed';
        releaseDrain();
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        await expect(drainCall).resolves.toEqual({ approved: false, reason: 'Prompt preempted wakeup' });
        await permissionRpc()({ id: drainReqId, approved: false, decision: 'abort' });
        expect(backend.cancelCalls).toHaveLength(0);
        await expect(bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'dispatched' }, {}))
            .resolves.toEqual({ approved: true });
        expect(latestPendingBridgeIds()).toHaveLength(0);

        releaseTurn2();
        queue.close();
        await run;
    });

    it.each(['pending', 'approved'])('defers reattachment when a bridge call is %s during wakeup setup', async (stage) => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-reattach-'));
        const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let finishSetup!: () => void;
        const setup = new Promise<void>((resolve) => { finishSetup = resolve; });
        const configure = vi.spyOn(backend, 'setMode').mockImplementationOnce(() => setup);
        const { run } = launch(session, [backend], { brainDir, reactivePollMs: 10, reactiveToolParkMs: 30 });
        try {
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
            writeFileSync(join(logsDir, 'transcript.jsonl'), [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({
                    step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
                    tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: '"hapi"', ToolName: '"ping_peer"' } }]
                })
            ].join('\n') + '\n');
            await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
            const { ping, pending, answer } = bridgeApprovals(client);
            const { authorizeToolCall } = mcpBridgeHarness.calls[0]!.options as { authorizeToolCall: HapiMcpToolAuthorizer };
            let finish!: () => void;
            const wakeup = authorizeToolCall('ping_peer', { message: 'during setup' }, {
                onSettled: (callback) => { finish = callback; }
            });
            const [requestId] = pending();
            expect(requestId).toBeDefined();
            if (stage === 'approved') await answer(requestId!, 'approved_for_session');
            finishSetup();
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(backend.prompts).toHaveLength(0);
            expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });
            if (stage === 'pending') {
                expect(pending()).toEqual([requestId]);
                await answer(requestId!, 'approved_for_session');
            }
            await expect(wakeup).resolves.toEqual({ approved: true });
            finish();
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            expect(backend.prompts).toHaveLength(1);
            await expect(ping('same wakeup')).resolves.toEqual({ approved: true });
            queue.push('first prompt', REVIEW, 'first');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            const next = ping('after user dispatch');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(next).resolves.toMatchObject({ approved: false });
        } finally {
            finishSetup();
            queue.close();
            await run;
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it('uses the permission mode of a dispatched steer into an internal wakeup', async () => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-steer-wakeup-'));
        const { session, queue, client } = makeSession();
        let mode: AgyMode = REVIEW;
        session.getPermissionMode = () => mode.permissionMode;
        const backend = new FakeAgyBackend();
        let release!: () => void;
        const hold = new Promise<void>((resolve) => { release = resolve; });
        backend.promptScripts.push(async () => {}, async () => hold);
        const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const { run } = launch(session, [backend], { brainDir, reactivePollMs: 10, reactiveToolParkMs: 30 });
        try {
            queue.push('initial', REVIEW, 'first');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            mode = { permissionMode: 'always-proceed' };
            writeFileSync(join(logsDir, 'transcript.jsonl'), [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({
                    step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
                    tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: '"hapi"', ToolName: '"ping_peer"' } }]
                })
            ].join('\n') + '\n');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            const { ping, pending, answer } = bridgeApprovals(client);
            const before = ping('before steer');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(before).resolves.toMatchObject({ approved: false });

            const steer = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
            queue.push('follow up', mode, 'follow');
            await expect(steer({ localId: 'follow' })).resolves.toEqual({ steered: true });
            const after = ping('after steer');
            expect(pending()).toEqual([]);
            await expect(after).resolves.toEqual({ approved: true });
            backend.steerCompletions[0]!.reject(Object.assign(new Error('Invalid params'), { code: -32602 }));
            await vi.waitFor(() => expect(queue.size()).toBe(1));
            const rejected = ping('after rejection');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(rejected).resolves.toMatchObject({ approved: false });
            await expect(steer({ localId: 'follow' })).resolves.toEqual({ steered: true });
            backend.echo!('follow up');
            const accepted = ping('after retry');
            expect(pending()).toEqual([]);
            await expect(accepted).resolves.toEqual({ approved: true });
            mode = REVIEW;
            const downgraded = ping('after downgrade');
            expect(pending()).toHaveLength(1);
            await answer(pending()[0]!, 'denied');
            await expect(downgraded).resolves.toMatchObject({ approved: false });
        } finally {
            for (const completion of backend.steerCompletions) completion.resolve('end_turn');
            release();
            queue.close();
            await run;
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it.each(['success', 'failure'])('defers Ready when Stop interrupts wakeup cursor sync before recovery %s', async (outcome) => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-wakeup-sync-'));
        const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        backend.resumeSessionGate = () => new Promise<void>((_resolve, reject) => {
            backend.onDisconnect = () => reject(new Error('connection closed'));
        });
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        replacement.resumeSessionGate = () => gate;
        if (outcome === 'failure') replacement.resumeError = new Error('resume rejected');
        const { run, launcher } = launch(session, [backend, replacement], { brainDir, reactivePollMs: 10, reactiveSettleMs: 20 });
        try {
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
            writeFileSync(join(logsDir, 'transcript.jsonl'), [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({
                    step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
                    tool_calls: [{ name: 'run_command', args: { CommandLine: '"build"' } }]
                }),
                JSON.stringify({
                    step_index: 3, source: 'MODEL', type: 'RUN_COMMAND', status: 'RUNNING',
                    content: 'Tool is running as a background task with task id: agy-conv-new/task-3'
                }),
                JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' })
            ].join('\n') + '\n');
            await vi.waitFor(() => expect(backend.resumeCalls).toEqual(['agy-conv-new']));
            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
            await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
            expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });
            expect(client.sendClaudeSessionMessage).not.toHaveBeenCalledWith(expect.objectContaining({
                subtype: 'background_tasks_changed', tasks: expect.arrayContaining([expect.objectContaining({ description: 'build' })])
            }));
            expect(launcher['backgroundCommands']).toHaveLength(0);
            release();
            if (outcome === 'failure') {
                await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual(expect.objectContaining({ type: 'error' })));
                expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });
            } else {
                await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
                expect(client.sendSessionEvent.mock.calls.filter(([event]) => event.type === 'ready')).toHaveLength(1);
            }
        } finally {
            release();
            queue.close();
            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)?.({});
            await run;
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it.each(['new message', 'Stop'])('interrupts an idle wakeup approval immediately on %s', async (action) => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-approval-interrupt-'));
        const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        const { run } = launch(session, [backend, replacement], { brainDir, reactivePollMs: 10 });
        const inspections = vi.spyOn(reactiveWakeup, 'inspectAgyReactiveSteps');
        let finish!: () => void;
        try {
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
            const { authorizeToolCall } = mcpBridgeHarness.calls[0]!.options as { authorizeToolCall: HapiMcpToolAuthorizer };
            const approval = authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-w' }, {
                onSettled: (callback) => { finish = callback; }
            });
            writeFileSync(join(logsDir, 'transcript.jsonl'),
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE' }) + '\n');
            await vi.waitFor(() => expect(inspections.mock.calls.length).toBeGreaterThanOrEqual(2));
            if (action === 'new message') {
                queue.push('next prompt', REVIEW, 'next');
                await vi.waitFor(() => expect(backend.prompts).toHaveLength(1), { timeout: 500 });
                expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['next']);
            } else {
                await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
                await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']), { timeout: 500 });
                expect(backend.prompts).toHaveLength(0);
            }
            await expect(approval).resolves.toMatchObject({ approved: false });
        } finally {
            finish?.();
            inspections.mockRestore();
            queue.close();
            await run;
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it('defers ACP wakeup reattachment through bridge approval and handler settlement past toolParkMs', async () => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-bridge-wakeup-'));
        const inspections = vi.spyOn(reactiveWakeup, 'inspectAgyReactiveSteps');
        try {
            const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
            mkdirSync(logsDir, { recursive: true });
            const transcriptPath = join(logsDir, 'transcript.jsonl');

            const { session, queue, client } = makeSession();
            const backend = new FakeAgyBackend();
            const { run } = launch(session, [backend], {
                brainDir,
                reactivePollMs: 10,
                reactiveSettleMs: 15,
                reactiveToolParkMs: 30
            });
            await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

            const { authorizeToolCall } = mcpBridgeHarness.calls[0]!.options as { authorizeToolCall: HapiMcpToolAuthorizer };
            const { pending: latestPendingBridgeIds } = bridgeApprovals(client);
            let finish!: () => void;
            const pendingInspect = authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-w' }, {
                onSettled: (callback) => { finish = callback; }
            });
            await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));

            // Write a wakeup transcript with an outstanding call_mcp_tool that would normally park at 30ms.
            writeFileSync(transcriptPath, [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({
                    step_index: 2,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: '"hapi"', ToolName: '"inspect_peer"' } }]
                })
            ].join('\n') + '\n');

            // Wait well beyond reactiveToolParkMs (30ms): no internal ACP prompt should be sent,
            // and the bridge approval card must remain open and actionable.
            await vi.waitFor(() => expect(inspections.mock.calls.length).toBeGreaterThanOrEqual(2));
            inspections.mockClear();
            await new Promise((resolve) => setTimeout(resolve, 120));
            const scansWhilePending = inspections.mock.calls.length;
            expect(backend.prompts).toHaveLength(0);
            expect(latestPendingBridgeIds()).toHaveLength(1);

            const permissionRpc = client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
            await permissionRpc({ id: latestPendingBridgeIds()[0], approved: true, decision: 'approved' });
            await expect(pendingInspect).resolves.toEqual({ approved: true });
            expect(latestPendingBridgeIds()).toEqual([]);
            await new Promise((resolve) => setTimeout(resolve, 120));
            expect(backend.prompts).toHaveLength(0);
            const scansBeforeSettlement = inspections.mock.calls.length;
            finish();
            await vi.waitFor(() => expect(inspections.mock.calls.length).toBeGreaterThan(scansBeforeSettlement), {
                interval: 5, timeout: 500
            });

            // Finish the wakeup transcript cleanly so runReactiveWakeup exits before queue closes.
            writeFileSync(transcriptPath, [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({
                    step_index: 2,
                    source: 'MODEL',
                    type: 'PLANNER_RESPONSE',
                    status: 'DONE',
                    tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: '"hapi"', ToolName: '"inspect_peer"' } }]
                }),
                JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' })
            ].join('\n') + '\n');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            expect(backend.prompts).toHaveLength(0);

            queue.close();
            await run;
            expect(scansWhilePending).toBeLessThanOrEqual(1);
            expect(scansBeforeSettlement).toBeLessThanOrEqual(2);
        } finally {
            inspections.mockRestore();
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it('blocks further sensitive calls and retires agy after aborting an autonomous wakeup bridge approval', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend], { cancelHardStopMs: 30 });
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        // No foreground prompt is open. First grant approved_for_session for link_pr.
        const linkPending = bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [linkId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: linkId, approved: true, decision: 'approved_for_session' });
        await expect(linkPending).resolves.toEqual({ approved: true });

        // Now abort an autonomous wakeup's spawn_peer approval card (still no foreground turn).
        const spawnPending = bridgeOpts.authorizeToolCall('spawn_peer', { directory: '/tmp', message: 'go' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [spawnId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: spawnId, approved: false, decision: 'abort' });
        await expect(spawnPending).resolves.toEqual({ approved: false, reason: 'Turn aborted' });
        expect(backend.cancelCalls).toContain('agy-conv-new');

        // Even a previously approved_for_session tool is now blocked while the autonomous abort is active.
        await expect(bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {}))
            .resolves.toEqual({ approved: false, reason: 'Antigravity bridge stopped' });

        // After cancelHardStopMs, the backend is retired if it stays alive.
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));

        queue.close();
        await run;
    });

    it.each(['card Abort', 'session Stop'])('clears earlier background commands after %s retires the process', async (action) => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-task-retirement-'));
        const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            const args = { CommandLine: 'previous build' };
            onUpdate({
                type: 'tool_call', id: 'previous', name: 'previous build', input: args, status: 'in_progress',
                kind: 'execute', nativeName: 'run_command', nativeArgs: args
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        const snapshots = () => client.sendClaudeSessionMessage.mock.calls
            .filter(([event]) => event.subtype === 'background_tasks_changed')
            .map(([event]) => event.tasks.map((task: { task_id: string }) => task.task_id));
        const results = () => client.sendAgentMessage.mock.calls
            .map(([message]) => message)
            .filter((message) => message.type === 'tool-call-result' && message.callId === 'previous');
        let finishDisconnect!: () => void;
        backend.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        const { run, launcher } = launch(session, [backend, replacement], { brainDir, reactivePollMs: 10, reactiveSettleMs: 20 });
        try {
            queue.push('start build', REVIEW, 'first');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            expect(snapshots()).toEqual([['previous']]);
            const { ping, pending, answer } = bridgeApprovals(client);
            const wakeup = ping('wakeup');
            if (action === 'card Abort') await answer(pending()[0]!, 'abort');
            else await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
            await expect(wakeup).resolves.toMatchObject({ approved: false });
            await vi.waitFor(() => expect(backend.disconnectOptions).toHaveLength(1));
            expect(results()).toMatchObject([
                { output: { stdout: expect.stringContaining('Running in the background') }, is_error: false }
            ]);
            finishDisconnect();
            await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
            expect(snapshots()).toEqual([['previous'], []]);
            expect(results()).toMatchObject([
                { is_error: false },
                { output: { stderr: expect.stringContaining('Antigravity stopped') }, is_error: true }
            ]);
            writeFileSync(join(logsDir, 'transcript.jsonl'), [
                JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'Wakeup' }),
                JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' })
            ].join('\n') + '\n');
            await vi.waitFor(() => expect(replacement.resumeCalls).toHaveLength(2));
            expect(snapshots()).toEqual([['previous'], []]);
            expect(results()).toHaveLength(2);
            expect(launcher['backgroundCommands']).toHaveLength(0);
        } finally {
            finishDisconnect();
            queue.close();
            await run;
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it.each(['card Abort', 'session Stop'])('acknowledges a %s while recovery waits for confirmed process exit', async (action) => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let finishDisconnect!: () => void;
        backend.disconnectGate = new Promise<void>((resolve) => { finishDisconnect = resolve; });
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const { ping, pending, answer } = bridgeApprovals(client);
        const wakeup = ping('wakeup');
        const acknowledged = vi.fn();
        const stop = client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!;
        const aborted = (action === 'card Abort'
            ? answer(pending()[0]!, 'abort')
            : Promise.all([stop({}), stop({})])).then(acknowledged);
        try {
            await vi.waitFor(() => expect(backend.disconnectOptions).toHaveLength(1));
            await vi.waitFor(() => expect(acknowledged).toHaveBeenCalledOnce());
            expect(backend.cancelCalls).toHaveLength(1);
            await expect(wakeup).resolves.toMatchObject({ approved: false });
            await expect(ping('late')).resolves.toEqual({ approved: false, reason: 'Antigravity bridge stopped' });
            expect(pending()).toHaveLength(0);
            expect(replacement.calls).toHaveLength(0);
            expect(mcpBridgeHarness.calls).toHaveLength(1);
            finishDisconnect();
            await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['agy-conv-new']));
        } finally {
            finishDisconnect();
            await aborted;
            queue.close();
            await run;
        }
    });

    it('retires a quiet autonomous backend immediately after bridge Abort', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        const { run } = launch(session, [backend, replacement], { cancelHardStopMs: 30 });
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        const spawnPending = bridgeOpts.authorizeToolCall('spawn_peer', { directory: '/tmp', message: 'go' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [spawnId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: spawnId, approved: false, decision: 'abort' });
        await expect(spawnPending).resolves.toEqual({ approved: false, reason: 'Turn aborted' });
        expect(backend.cancelCalls).toContain('agy-conv-new');

        expect(backend.disconnected).toBe(true);
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        expect(mcpBridgeHarness.calls).toHaveLength(2);

        // Calls from the old bridge stay blocked after the new backend resumes.
        await expect(bridgeOpts.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-late' }, {}))
            .resolves.toEqual({ approved: false, reason: 'Antigravity bridge stopped' });
        expect(latestPendingBridgeIds()).toHaveLength(0);
        const replacementBridge = mcpBridgeHarness.calls[1]!.options as typeof bridgeOpts;
        const newPending = replacementBridge.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-new' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [newId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: newId, approved: true, decision: 'approved' });
        await expect(newPending).resolves.toEqual({ approved: true });
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));

        queue.close();
        await run;
    });

    it.each([0, 1, 2])('keeps a queued prompt after a wakeup abort and %i failed resumes', async (failures) => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const failed = Array.from({ length: failures }, () => {
            const attempt = new FakeAgyBackend();
            attempt.resumeError = new Error('temporary resume failure');
            return attempt;
        });
        const replacement = new FakeAgyBackend();
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        const { run } = launch(session, [backend, ...failed, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const { ping, pending, answer } = bridgeApprovals(client);
        const wakeup = ping('hi');
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await answer(pending()[0]!, 'abort');
        await expect(wakeup).resolves.toMatchObject({ approved: false });
        releaseSetup();
        try {
            if (failures === 2) {
                await vi.waitFor(() => expect(failed[1]!.disconnected).toBe(true));
                await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
                await new Promise<void>((resolve) => setImmediate(resolve));
                expect(replacement.calls).toEqual([]);
                expect(queue.peekByLocalId('next')?.message).toBe('next prompt');
                queue.push('new work', REVIEW, 'later');
            }
            await vi.waitFor(() => expect(replacement.prompts).toHaveLength(failures === 2 ? 2 : 1));
            expect(replacement.prompts[0]).toEqual([{ type: 'text', text: 'next prompt' }]);
            expect(replacement.resumeCalls).toEqual(['agy-conv-new']);
            for (const attempt of failed) {
                expect(attempt.disconnected).toBe(true);
                expect(attempt.newSessionConfigs).toHaveLength(0);
                expect(attempt.prompts).toHaveLength(0);
            }
            expect(backend.prompts).toHaveLength(0);
            expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'next prompt' });
        } finally {
            queue.close();
            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)?.({});
            await run;
        }
    });

    it('allows discarding the queued prompt while the stopped wakeup session resumes', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let releaseSetup!: () => void;
        let releaseResume!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
        replacement.resumeSessionGate = () => resumeGate;
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        expect(queue.cancelByLocalId('next')).toBe('in-flight');
        releaseSetup();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        const resumedBridge = mcpBridgeHarness.calls[1]!.options as typeof bridgeOpts;
        const resumeApproval = resumedBridge.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const resumeRequest = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: resumeRequest, approved: false, decision: 'denied' });
        await expect(resumeApproval).resolves.toEqual({ approved: false, reason: 'User denied inspect_peer' });
        expect(queue.cancelByLocalId('next')).toBe(true);
        releaseResume();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(replacement.prompts).toHaveLength(0);
        queue.close();
        await run;
    });

    it('restarts again when a bridge approval is aborted during recovery resume', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        const recovered = new FakeAgyBackend();
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        replacement.resumeSessionGate = () => new Promise<void>((_resolve, reject) => {
            replacement.onDisconnect = () => reject(new Error('connection closed'));
        });
        const { run } = launch(session, [backend, replacement, recovered]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const firstBridge = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = firstBridge.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const firstId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: firstId, approved: false, decision: 'abort' });
        await pending;
        releaseSetup();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        const nextBridge = mcpBridgeHarness.calls[1]!.options as typeof firstBridge;
        const nextPending = nextBridge.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const nextId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: nextId, approved: false, decision: 'abort' });
        await nextPending;
        await vi.waitFor(() => expect(recovered.resumeCalls).toEqual(['agy-conv-new']));
        queue.close();
        await run;
    });

    it('restores an unsent retry when Stop arrives during the turn cleanup', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let releaseSetup!: () => void;
        let releaseFlush!: () => void;
        const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        backend.flushPendingMessageBuffers = vi.fn(() => flushGate);
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        releaseSetup();
        await vi.waitFor(() => expect(backend.flushPendingMessageBuffers).toHaveBeenCalled());
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        releaseFlush();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: 'next prompt' }));
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['next']);
        queue.close();
        await run;
    });

    it('keeps the queued prompt and does not create a new conversation when Stop recovery cannot resume', async () => {
        vi.mocked(probeAgySignIn).mockResolvedValue('inconclusive');
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        const recovered = new FakeAgyBackend();
        replacement.resumeError = new Error('resume rejected');
        let releaseSetup!: () => void;
        let releaseResume!: () => void;
        let releaseRecovery!: () => void;
        const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
        const recoveryGate = new Promise<void>((resolve) => { releaseRecovery = resolve; });
        replacement.resumeSessionGate = () => resumeGate;
        recovered.resumeSessionGate = () => recoveryGate;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        const { run } = launch(session, [backend, replacement, recovered]);
        let ended = false;
        void run.then(() => { ended = true; });
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        releaseSetup();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        queue.push('retry', REVIEW, 'retry');
        releaseResume();
        await vi.waitFor(() => expect(sessionEvents(client)).toEqual(expect.arrayContaining([
            expect.objectContaining({ type: 'error', message: expect.stringContaining('Failed to restart Antigravity after Stop') })
        ])));
        expect(replacement.newSessionConfigs).toHaveLength(0);
        expect(replacement.prompts).toHaveLength(0);
        expect(queue.peekByLocalId('next')?.message).toBe('next prompt');
        expect(ended).toBe(false);
        expect(queue.cancelByLocalId('next')).toBe(true);
        releaseRecovery();
        await vi.waitFor(() => expect(recovered.prompts).toHaveLength(1));
        expect(recovered.resumeCalls).toEqual(['agy-conv-new']);
        expect(recovered.newSessionConfigs).toHaveLength(0);
        queue.close();
        await run;
    });

    it('does not retry recovery when the failed replacement process cannot be retired', async () => {
        vi.mocked(probeAgySignIn).mockResolvedValue('inconclusive');
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        replacement.resumeError = new Error('resume rejected');
        replacement.disconnectError = new Error('process still running');
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'next');
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        releaseSetup();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual(expect.objectContaining({
            type: 'error', message: expect.stringContaining('process still running')
        })));
        await vi.waitFor(() => expect(replacement.disconnectOptions).toHaveLength(1));
        await run;
        expect(mcpBridgeHarness.calls).toHaveLength(2);
        expect(queue.peekByLocalId('next')?.message).toBe('next prompt');
    });

    it('recovers the original conversation when a bridge approval is aborted during initial resume', async () => {
        vi.mocked(probeAgySignIn).mockResolvedValue('inconclusive');
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-initial-stop-'));
        const logsDir = join(brainDir, 'original', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        writeFileSync(join(logsDir, 'transcript.jsonl'), `${JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'old' })}\n`);
        const { session, queue, client } = makeSession('original');
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        replacement.getAgentVersion = () => '1.5.13';
        let releaseResume!: () => void;
        const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
        replacement.resumeSessionGate = () => resumeGate;
        backend.resumeSessionGate = () => new Promise<void>((_resolve, reject) => {
            backend.onDisconnect = () => reject(new Error('connection closed'));
        });
        const { run, launcher } = launch(session, [backend, replacement], { brainDir });
        await vi.waitFor(() => expect(backend.resumeCalls).toEqual(['original']));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        await vi.waitFor(() => expect(replacement.resumeCalls).toEqual(['original']));
        expect(replacement.idleMessageHandler).not.toBeNull();
        replacement.idleMessageHandler?.({ type: 'text', text: 'live during resume' });
        expect(client.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', message: 'live during resume' }));
        expect((launcher as unknown as { lastTranscriptStepIndex: number }).lastTranscriptStepIndex).toBe(5);
        expect(replacement.newSessionConfigs).toHaveLength(0);
        expect(mcpBridgeHarness.calls).toHaveLength(2);
        releaseResume();
        queue.close();
        await run;
        rmSync(brainDir, { recursive: true, force: true });
    });

    it('ends without fallback when an initially resuming process cannot be retired', async () => {
        vi.mocked(probeAgySignIn).mockResolvedValue('inconclusive');
        const { session, queue, client } = makeSession('original');
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        backend.disconnectError = new Error('process still running');
        backend.resumeSessionGate = () => new Promise<void>((_resolve, reject) => {
            backend.onDisconnect = () => reject(new Error('connection closed'));
        });
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(backend.resumeCalls).toEqual(['original']));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        await run;
        expect(replacement.resumeCalls).toHaveLength(0);
        expect(replacement.newSessionConfigs).toHaveLength(0);
        expect(sessionEvents(client)).toContainEqual(expect.objectContaining({
            type: 'error', message: expect.stringContaining('could not be stopped safely')
        }));
        queue.close();
    });

    it('does not retry a prompt dispatched while its earlier wakeup is being stopped', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let releaseDispatch!: () => void;
        const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
        backend.prompt = vi.fn(async (_sessionId, _content, _onUpdate, options) => {
            await dispatchGate;
            options?.timing?.onSent?.();
            throw new Error('connection closed after dispatch');
        });
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        let requestId: string | undefined;
        await vi.waitFor(() => {
            let state: { requests?: Record<string, unknown> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (value: typeof state) => typeof state)(state);
            }
            requestId = Object.keys(state.requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
            expect(requestId).toBeDefined();
        });
        queue.push('next prompt', REVIEW, 'next');
        await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce());
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        releaseDispatch();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        expect(replacement.prompts).toHaveLength(0);
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['next']);
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'next prompt' });
        queue.close();
        await run;
    });

    it('does not retry an indeterminate prompt dispatch after aborting an earlier wakeup', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        let releaseDispatch!: () => void;
        const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
        backend.prompt = vi.fn(async () => {
            await dispatchGate;
            const error = new Error('connection closed while writing');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            throw error;
        });
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', REVIEW, 'next');
        await vi.waitFor(() => expect(backend.prompt).toHaveBeenCalledOnce());
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        releaseDispatch();
        await vi.waitFor(() => expect(replacement.resumeCalls).toContain('agy-conv-new'));
        expect(replacement.prompts).toHaveLength(0);
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['next']);
        expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'next prompt' });
        queue.close();
        await run;
    });

    it('skips an unsent prompt after stopping the earlier wakeup and retries it once', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const replacement = new FakeAgyBackend();
        backend.preSendDelayMs = 150;
        const prompt = vi.spyOn(backend, 'prompt');
        const { run, launcher } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {}).some((id) => id.startsWith('hapi-mcp-'))).toBe(true));
        const requestId = Object.keys(agentState(client).requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
        queue.push('next prompt', REVIEW, 'next');
        await vi.waitFor(() => expect(prompt).toHaveBeenCalledOnce());
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        await vi.waitFor(() => expect(replacement.prompts).toHaveLength(1));
        expect(backend.prompts).toHaveLength(0);
        expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['next']);
        const inputs = launcher['messageBuffer'].getMessages().filter((entry) => entry.type === 'user');
        queue.close();
        await run;
        expect(inputs.map((entry) => entry.content)).toEqual(['next prompt']);
    });

    it('does not preserve an internal wakeup as a user prompt when its approval is aborted', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let releaseSetup!: () => void;
        backend.setModelGate = new Promise<void>((resolve) => { releaseSetup = resolve; });
        const { run, launcher } = launch(session, [backend, new FakeAgyBackend()]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const internal = launcher as unknown as {
            runTurn: (message: string, mode: AgyMode, hash: string, ids: string[], options: { internalWakeup: boolean }) => Promise<void>;
            retryTurnAfterWakeupAbort: unknown;
        };
        const turn = internal.runTurn('continue wakeup', { permissionMode: 'request-review', model: 'gemini-4-argon-high' }, 'mode', [], { internalWakeup: true });
        await vi.waitFor(() => expect(backend.setModeCalls).toHaveLength(1));
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        let requestId: string | undefined;
        await vi.waitFor(() => {
            let state: { requests?: Record<string, unknown> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (value: typeof state) => typeof state)(state);
            }
            requestId = Object.keys(state.requests ?? {}).find((id) => id.startsWith('hapi-mcp-'));
            expect(requestId).toBeDefined();
        });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!({ id: requestId, approved: false, decision: 'abort' });
        await pending;
        expect(internal.retryTurnAfterWakeupAbort).toBeNull();
        releaseSetup();
        await turn;
        queue.close();
        await run;
    });

    it('does not create a replacement bridge when the stopped backend cannot be retired', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.disconnectError = new Error('process exit unconfirmed');
        const replacement = new FakeAgyBackend();
        const { run } = launch(session, [backend, replacement]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());
        const bridgeOpts = mcpBridgeHarness.calls[0]!.options as {
            authorizeToolCall: (name: string, args: Record<string, unknown>, context: object) => Promise<unknown>;
        };
        const pending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer', message: 'hi' }, {});
        await vi.waitFor(() => expect(client.updateAgentState).toHaveBeenCalled());
        await vi.waitFor(() => {
            const states = client.updateAgentState.mock.calls.map(([update]) => (update as (state: object) => { requests?: object })({}));
            expect(states.some((state) => Object.keys(state.requests ?? {}).some((id) => id.startsWith('hapi-mcp-')))).toBe(true);
        });
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await pending;
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(mcpBridgeHarness.calls).toHaveLength(1);
        expect(replacement.resumeCalls).toHaveLength(0);
        queue.close();
        await run;
    });

    it('applies the autonomous abort guard on session Stop and retires an unresponsive backend', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend], { cancelHardStopMs: 30 });
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const abortRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        // Grant approved_for_session for link_pr first.
        const linkPending = bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [linkId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: linkId, approved: true, decision: 'approved_for_session' });
        await expect(linkPending).resolves.toEqual({ approved: true });

        // Open an autonomous bridge approval and press session Stop.
        const pingPending = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-stop', message: 'hi' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        await abortRpc()();
        await expect(pingPending).resolves.toEqual({ approved: false, reason: 'User aborted' });
        expect(backend.cancelCalls).toContain('agy-conv-new');

        // Unresponsive agy keeps calling a session-approved sensitive tool: blocked and retired.
        await expect(bridgeOpts.authorizeToolCall('link_pr', { url: 'https://github.com/tiann/hapi/pull/2849' }, {}))
            .resolves.toEqual({ approved: false, reason: 'Antigravity bridge stopped' });
        await vi.waitFor(() => expect(backend.disconnected).toBe(true));

        queue.close();
        await run;
    });

    it('keeps wakeup permissions unchanged when an always-proceed turn fails before ACP dispatch, and expires stale one-shot ACP grants on dispatch', async () => {
        const { session, queue, client } = makeSession();
        let currentSessionMode: 'request-review' | 'always-proceed' = 'request-review';
        session.getPermissionMode = () => currentSessionMode;
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {});
        let releaseTurn3!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releaseTurn3 = resolve; });
        });

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalledOnce());

        const bridgeOpts = mcpBridgeHarness.calls[0]?.options as {
            authorizeToolCall: (
                toolName: string,
                args: Record<string, unknown>,
                context: { signal?: AbortSignal }
            ) => Promise<{ approved: boolean; reason?: string }>;
        };
        const permissionRpc = () => client.rpcHandlerManager.handlers.get(RPC_METHODS.Permission)!;
        const latestPendingBridgeIds = () => {
            let state: { requests?: Record<string, { tool: string; arguments: unknown }> } = {};
            for (const [updater] of client.updateAgentState.mock.calls) {
                state = (updater as (s: typeof state) => typeof state)(state);
            }
            return Object.entries(state.requests ?? {}).filter(([id]) => id.startsWith('hapi-mcp-'));
        };

        // Turn 1 dispatches under request-review.
        queue.push('turn 1', REVIEW, 'turn-1');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        const existingWakeupCall = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-existing', message: 'pending' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [existingWakeupId] = latestPendingBridgeIds()[0]!;
        queue.push('/swarm board', REVIEW, 'local-board-pending');
        await vi.waitFor(() => expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['local-board-pending']));
        expect(latestPendingBridgeIds().map(([id]) => id)).toContain(existingWakeupId);

        // Turn 2 was queued under always-proceed, operator switched back to request-review,
        // and Turn 2 fails during setModel BEFORE ACP dispatch.
        currentSessionMode = 'request-review';
        backend.setModelError = new Error('model switch failed');
        queue.push('failed always-proceed turn', { permissionMode: 'always-proceed', model: 'gemini-4-argon-high' }, 'turn-2');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual(
            expect.objectContaining({ type: 'error', message: expect.stringContaining('model switch failed') })
        ));
        backend.setModelError = null;
        expect(latestPendingBridgeIds().map(([id]) => id)).toContain(existingWakeupId);
        await permissionRpc()({ id: existingWakeupId, approved: false, decision: 'denied' });
        await expect(existingWakeupCall).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });

        // A still-running wakeup must NOT inherit the undispatched always-proceed mode.
        const wakeupCall = bridgeOpts.authorizeToolCall('ping_peer', { sessionIdPrefix: 'peer-1', message: 'still review' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [wakeupReqId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: wakeupReqId, approved: false, decision: 'denied' });
        await expect(wakeupCall).resolves.toEqual({ approved: false, reason: 'User denied ping_peer' });

        // Approve a one-shot ACP grant while idle, then preempt it with a new foreground prompt (plan mode):
        // the unused grant must expire at dispatch and NOT be consumable in the new prompt.
        backend.permissionHandler!({
            id: 'acp-stale-grant',
            sessionId: 'agy-conv-new',
            toolCallId: 'call_acp_stale_grant',
            title: 'MCP hapi:inspect_peer',
            kind: 'other',
            rawInput: { ServerName: 'hapi', ToolName: 'inspect_peer', Arguments: { sessionIdPrefix: 'peer-stale' } },
            options: [
                { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
            ]
        });
        await permissionRpc()({ id: 'acp-stale-grant', approved: true, decision: 'approved' });

        queue.push('turn 3 under plan', { permissionMode: 'plan' }, 'turn-3');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));

        const staleAttempt = bridgeOpts.authorizeToolCall('inspect_peer', { sessionIdPrefix: 'peer-stale' }, {});
        await vi.waitFor(() => expect(latestPendingBridgeIds()).toHaveLength(1));
        const [staleReqId] = latestPendingBridgeIds()[0]!;
        await permissionRpc()({ id: staleReqId, approved: false, decision: 'denied' });
        await expect(staleAttempt).resolves.toEqual({ approved: false, reason: 'User denied inspect_peer' });

        releaseTurn3();
        queue.close();
        await run;
    });

    it('falls back to @path text when queued imageAttachments arrive and supportsImagePrompts is false', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.supportsImages = false;

        queue.push('describe this', {
            permissionMode: 'request-review',
            imageAttachments: [{ path: '/uploads/shot.png', mimeType: 'image/png', filename: 'shot.png' }]
        }, 'img-1');
        queue.close();

        await launch(session, [backend]).run;
        expect(backend.prompts).toEqual([[{ type: 'text', text: '@/uploads/shot.png\n\ndescribe this' }]]);
    });

    it('steers image follow-ups onto text turns and text follow-ups onto image turns when config matches', async () => {
        const backend = new FakeAgyBackend();
        backend.supportsImages = false;
        const { session, queue, client } = makeSession();
        let releaseTextTurn!: () => void;
        let releaseImageTurn!: () => void;

        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't-text', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { releaseTextTurn = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't-img', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { releaseImageTurn = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });

        queue.push('initial text turn', REVIEW, 'turn-text');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        const steerHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
        queue.push('@/uploads/follow.png\n\ncheck this image', {
            ...REVIEW,
            imageAttachments: [{ path: '/uploads/follow.png', mimeType: 'image/png', filename: 'follow.png' }]
        }, 'steer-img');
        await expect(steerHandler({ localId: 'steer-img' })).resolves.toEqual({ steered: true });
        releaseTextTurn();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')).toHaveLength(1));

        queue.push('@/uploads/start.png', {
            ...REVIEW,
            imageAttachments: [{ path: '/uploads/start.png', mimeType: 'image/png', filename: 'start.png' }]
        }, 'turn-img');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));

        queue.push('plain text steer', REVIEW, 'steer-text');
        await expect(steerHandler({ localId: 'steer-text' })).resolves.toEqual({ steered: true });
        releaseImageTurn();
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')).toHaveLength(2));

        queue.close();
        await run;
    });

    it('restores original @path draft when Stop cancels an image-only turn before answer', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.supportsImages = false;
        let cancelled!: () => void;
        backend.onCancel = () => cancelled?.();
        backend.promptScripts.push(async (onUpdate) => {
            backend.echo!('@/uploads/only.png');
            await new Promise<void>((resolve) => { cancelled = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
        });

        queue.push('@/uploads/only.png', {
            ...REVIEW,
            imageAttachments: [{ path: '/uploads/only.png', mimeType: 'image/png', filename: 'only.png' }]
        }, 'img-abort');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;

        expect(sessionEvents(client)).toContainEqual({ type: 'abort-restore', text: '@/uploads/only.png' });
    });

    it('accepts an image-only inlined steer when echoed before Stop instead of marking it indeterminate', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'steer-only.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded.success).toBe(true);
            const imgPath = uploaded.path;

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            let releaseMain!: () => void;
            backend.onCancel = () => {
                backend.steerCompletions[0]?.resolve('cancelled');
                releaseMain?.();
            };
            backend.promptScripts.push(async (onUpdate) => {
                backend.echo!('start turn');
                onUpdate({ type: 'tool_call', id: 't-main', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releaseMain = resolve; });
                onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
            });

            queue.push('start turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend]);
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

            queue.push(`@${imgPath}`, {
                ...REVIEW,
                imageAttachments: [{ path: imgPath, mimeType: 'image/png', filename: 'steer-only.png' }]
            }, 'steer-img-only');
            const steerHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
            await expect(steerHandler({ localId: 'steer-img-only' })).resolves.toEqual({ steered: true });
            expect(backend.steerPrompts).toEqual([
                [{ type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') }]
            ]);

            // agy echoes the image chunk when folding the steer into the turn, before the user presses Stop.
            backend.echo!(formatAcpImageEchoToken('image/png', pngBytes.toString('base64')));
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-img-only'], { steered: true });

            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            queue.close();
            await run;

            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('distinguishes two identically captioned image steers that differ only in the middle of the payload and does not prematurely consume a text-only steer with the same caption', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const prefix = Buffer.alloc(96, 0x41);
        const suffix = Buffer.alloc(96, 0x5a);
        const pngBytes1 = Buffer.concat([prefix, Buffer.from('MIDDLE_PAYLOAD_ONE_1111'), suffix]);
        const pngBytes2 = Buffer.concat([prefix, Buffer.from('MIDDLE_PAYLOAD_TWO_2222'), suffix]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded1 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'first.png',
                content: pngBytes1.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            const uploaded2 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'second.png',
                content: pngBytes2.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded1.success).toBe(true);
            expect(uploaded2.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            let releaseMain!: () => void;
            backend.onCancel = () => {
                for (const sc of backend.steerCompletions) {
                    sc.resolve('cancelled');
                }
                releaseMain?.();
            };
            backend.promptScripts.push(async (onUpdate) => {
                backend.echo!('start turn');
                onUpdate({ type: 'tool_call', id: 't-main', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releaseMain = resolve; });
                onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
            });

            queue.push('start turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend]);
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

            const steerHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
            const caption = 'x'.repeat(64 * 1024 - 12) + ' same caption';
            queue.push('caption', REVIEW, 'steer-text-only');
            queue.push(`@${uploaded1.path}\n\n${caption}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded1.path, mimeType: 'image/png', filename: 'first.png' }]
            }, 'steer-captioned-1');
            queue.push(`@${uploaded2.path}\n\n${caption}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded2.path, mimeType: 'image/png', filename: 'second.png' }]
            }, 'steer-captioned-2');

            await expect(steerHandler({ localId: 'steer-text-only' })).resolves.toEqual({ steered: true });
            await expect(steerHandler({ localId: 'steer-captioned-1' })).resolves.toEqual({ steered: true });
            await expect(steerHandler({ localId: 'steer-captioned-2' })).resolves.toEqual({ steered: true });

            // agy echoes the SECOND captioned image steer's caption and image block before the user presses Stop.
            backend.echo!(caption);
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-text-only'], { steered: true });
            backend.echo!(formatAcpImageEchoToken('image/png', pngBytes2.toString('base64')));
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-captioned-2'], { steered: true });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-text-only'], { steered: true });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-captioned-1'], { steered: true });

            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            queue.close();
            await run;

            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-text-only']);
            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-captioned-1']);
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalledWith(['steer-captioned-2']);
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('does not misattribute a coalesced image caption suffix to a shorter text steer', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            'base64'
        );
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'chart.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            let releaseMain!: () => void;
            backend.onCancel = () => {
                for (const sc of backend.steerCompletions) {
                    sc.resolve('cancelled');
                }
                releaseMain?.();
            };
            backend.promptScripts.push(async (onUpdate) => {
                backend.echo!('start turn');
                onUpdate({ type: 'tool_call', id: 't-main', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releaseMain = resolve; });
                onUpdate({ type: 'turn_complete', stopReason: 'cancelled' });
            });

            queue.push('start turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend]);
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

            const steerHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.SteerQueuedMessage)!;
            queue.push('ok', REVIEW, 'steer-ok');
            queue.push('show chart', REVIEW, 'steer-short');
            queue.push(`@${uploaded.path}\n\nplease show chart`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded.path, mimeType: 'image/png', filename: 'chart.png' }]
            }, 'steer-img');

            await expect(steerHandler({ localId: 'steer-ok' })).resolves.toEqual({ steered: true });
            await expect(steerHandler({ localId: 'steer-short' })).resolves.toEqual({ steered: true });
            await expect(steerHandler({ localId: 'steer-img' })).resolves.toEqual({ steered: true });

            // Coalesced text chunk echoes 'ok' and the image steer's caption before the image chunk arrives.
            backend.echo!('ok\nplease show chart');
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-ok'], { steered: true });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-short'], { steered: true });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-img'], { steered: true });

            backend.echo!(formatAcpImageEchoToken('image/png', pngBytes.toString('base64')));
            expect(client.emitMessagesConsumed).toHaveBeenCalledWith(['steer-img'], { steered: true });
            expect(client.emitMessagesConsumed).not.toHaveBeenCalledWith(['steer-short'], { steered: true });

            await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            queue.close();
            await run;

            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-short']);
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalledWith(['steer-ok']);
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalledWith(['steer-img']);
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });
});
