import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentMessage, FormElicitationRequest, FormElicitationResponse, PermissionRequest, PromptContent } from '@/agent/types';
import { formatAcpImageEchoToken, AcpSdkBackend } from '@/agent/backends/acp';
import { ACP_INDETERMINATE_SYMBOL, isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport';
import agySteeredTurn from '@/agent/backends/acp/__fixtures__/agy-steered-turn.json';
import { probeAgySignIn } from '@/modules/common/agyModels';
import { AgySession } from './session';
import * as agyNativeTitle from './agyNativeTitle';
import { RemoteLauncherBase, type RemoteLauncherTerminalHandlers } from '@/modules/common/remote/RemoteLauncherBase';
import type { AgyMode } from './types';
import {
    AgyAcpRemoteLauncher,
    AgyAcpStartError,
    addAgyUsage,
    agyAcpModeForPermission,
    agyRoundSegments,
    agyRoundSummary,
    isAgyQuestionRequest,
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
            args: ['mcp', '--url', 'http://127.0.0.1:0/mcp']
        }
    } as Record<string, { command: string; args: string[] }>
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
    readonly wireEvents: string[] = [];
    readonly resumeCalls: string[] = [];
    readonly newSessionConfigs: Array<{ cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> }> = [];
    readonly resumeSessionConfigs: Array<{ sessionId: string; cwd: string; mcpServers: unknown[]; meta?: Record<string, unknown> }> = [];
    readonly cancelCalls: string[] = [];
    currentModelId = 'gemini-4-argon-medium';
    availableModes: string[] = [];
    resumeError: Error | null = null;
    setModelError: Error | null = null;
    promptScripts: PromptScript[] = [];
    disconnected = false;
    supportsSystemPromptAppend = false;
    supportsImages = false;
    onExit: (() => void) | null = null;
    setExitListener(listener: () => void): void {
        this.onExit = listener;
    }
    drainStarted = false;
    drainHook: (() => Promise<void> | void) | null = null;

    initializeGate: Promise<void> | null = null;
    async initialize(): Promise<void> {
        this.calls.push('initialize');
        if (this.initializeGate) await this.initializeGate;
    }
    alive = true;
    isTransportAlive(): boolean {
        return this.alive;
    }
    agentVersion: string | null = null;
    getAgentVersion(): string | null {
        return this.agentVersion;
    }
    hasMessageHandler(): boolean {
        return false;
    }
    async flushPendingMessageBuffers(): Promise<void> {}
    supportsSessionResume(): boolean {
        return true;
    }
    supportsFork = false;
    supportsSessionFork(): boolean {
        return this.supportsFork;
    }
    readonly forkCalls: Array<{ sessionId: string; messageId?: string }> = [];
    readonly closeCalls: string[] = [];
    async forkSession(config: { sessionId: string }, afterMessageId?: string): Promise<string> {
        this.forkCalls.push({ sessionId: config.sessionId, ...(afterMessageId ? { messageId: afterMessageId } : {}) });
        return 'agy-conv-fork';
    }
    async closeSession(sessionId: string): Promise<void> {
        this.closeCalls.push(sessionId);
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
    getSessionModesMetadata() {
        return { availableModes: this.availableModes };
    }
    // Like AcpSdkBackend: waits for the late output unless told that agy has answered.
    async setMode(_sessionId: string, modeId: string, options?: { afterAnswer?: boolean }): Promise<void> {
        if (this.draining && !options?.afterAnswer) {
            await new Promise<void>((resolve) => this.drained.push(resolve));
        }
        if (this.setModeError) throw this.setModeError;
        this.wireEvents.push(`mode:${modeId}`);
        this.setModeCalls.push(modeId);
        await this.setModeGate;
    }
    setModeError: Error | null = null;
    setModeGate: Promise<void> | null = null;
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
    postResponseDrainMs = 0;
    draining = false;
    private drained: Array<() => void> = [];
    private openSteers = 0;
    isPromptRequestInFlight(): boolean {
        return this.promptInFlight;
    }
    lastSessionUpdateAt = 0;
    getLastSessionUpdateAt(): number {
        return this.lastSessionUpdateAt;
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
            beforeHandlerSwap?: () => Promise<void>
            timing?: { onSent?: () => void; onAnswered?: () => void }
        }
    ): Promise<boolean> {
        const timing = options?.timing;
        if (this.preSendDelayMs) await new Promise((resolve) => setTimeout(resolve, this.preSendDelayMs));
        if (this.disconnected) {
            const error = new Error('ACP transport closed');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            throw error;
        }
        this.wireEvents.push('prompt:drain-start');
        this.drainStarted = true;
        if (this.drainHook) await this.drainHook();
        this.wireEvents.push('prompt:drain-end');
        await options?.beforeHandlerSwap?.();
        if (options?.shouldSend && !options.shouldSend()) return false;
        this.wireEvents.push('session/prompt');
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
            this.draining = this.postResponseDrainMs > 0;
            timing?.onAnswered?.();
        }
        if (this.postResponseDrainMs) {
            await new Promise((resolve) => setTimeout(resolve, this.postResponseDrainMs));
            this.draining = false;
            this.drained.splice(0).forEach((resolve) => resolve());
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
        // agy answered (or cancelled/refused), but HAPI is still draining late output.
        answer: (outcome?: 'answered' | 'cancelled' | 'refused' | 'lost') => void;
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
        let answer!: (outcome?: 'answered' | 'cancelled' | 'refused' | 'lost') => void;
        const answered = new Promise<'answered' | 'cancelled' | 'refused' | 'lost'>((res) => { answer = (outcome = 'answered') => res(outcome); });
        void completed.then(
            (stopReason) => answer(stopReason === 'cancelled' ? 'cancelled' : 'answered'),
            (error) => answer(isAcpIndeterminateError(error) ? 'lost' : 'refused')
        );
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
    usageUpdateListener: ((message: AgentMessage) => void) | null = null;
    setUsageUpdateListener(listener: ((message: AgentMessage) => void) | null): void {
        this.usageUpdateListener = listener;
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
    readonly disconnectOptions: Array<{ waitForTransport?: boolean } | undefined> = [];
    async disconnect(options?: { waitForTransport?: boolean }): Promise<void> {
        this.disconnectOptions.push(options);
        this.disconnected = true;
        this.onDisconnect?.();
        if (this.disconnectGate) await this.disconnectGate;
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
        emitSessionReady: vi.fn(),
        flushMetadata: vi.fn(async () => true)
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
    opts: { cancelHardStopMs?: number; stalledTurnMs?: number; killSettleMs?: number; brainDir?: string } = {}
) {
    const created: FakeAgyBackend[] = [];
    const launcher = new AgyAcpRemoteLauncher(session, {
        steerCancelGraceMs: 50,
        cancelHardStopMs: opts.cancelHardStopMs ?? 2_000,
        stalledTurnMs: opts.stalledTurnMs,
        killSettleMs: opts.killSettleMs,
        brainDir: opts.brainDir,
        createBackend: () => {
            const backend = backends.shift() ?? new FakeAgyBackend();
            created.push(backend);
            return backend as unknown as AcpSdkBackend;
        }
    });
    return { run: launcher.launch(), created };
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
            backend.newSessionError = new Error('startup failed');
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
        expect(retrying.disconnectOptions).toEqual([{ waitForTransport: true }]);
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
            expect(retrying.disconnectOptions).toEqual([{ waitForTransport: true }]);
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
        session.setPermissionMode('acceptEdits');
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

    it('publishes the ACP-advertised modes into session metadata and clears stale ones', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'accept-edits', 'auto', 'plan'];
        queue.push('hello', { ...REVIEW }, 'local-1');
        queue.close();

        await launch(session, [backend]).run;

        const advertised = client.updateMetadata.mock.calls
            .reduce((current, [update]) => (update as (m: object) => object)(current), {}) as {
            agyAvailableModes?: string[];
        };
        expect(advertised.agyAvailableModes).toEqual(['default', 'accept-edits', 'auto', 'plan']);
    });

    it('clears a stale advertised list when agy reports no modes', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = [];
        queue.push('hello', { ...REVIEW }, 'local-1');
        queue.close();

        await launch(session, [backend]).run;

        const metadata = client.updateMetadata.mock.calls
            .reduce<Record<string, unknown>>((current, [update]) => (update as (m: unknown) => Record<string, unknown>)(current), {
                agyAvailableModes: ['auto']
            }) as { agyAvailableModes?: string[] };
        expect(metadata.agyAvailableModes).toBeUndefined();
    });

    it('stops offering Auto once an idle agy process has exited', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        queue.push('hello', { ...REVIEW }, 'local-1');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        const published = () => (client.updateMetadata.mock.calls
            .reduce((current, [update]) => (update as (m: object) => object)(current), {}) as { agyAvailableModes?: string[] })
            .agyAvailableModes;
        expect(session.getAdvertisedAgyModes?.()).toEqual(['default', 'auto']);
        expect(published()).toEqual(['default', 'auto']);

        backend.alive = false;
        backend.onExit!();
        expect(session.getAdvertisedAgyModes?.()).toBeNull();
        expect(published()).toBeUndefined();

        queue.close();
        await run;
    });

    it('refuses an Auto turn agy does not advertise instead of downgrading it', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        queue.push('go', { permissionMode: 'auto' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.setModeCalls).not.toContain('auto');
        expect(backend.prompts).toEqual([]);
        expect(sessionEvents(session.client as never)).toContainEqual({
            type: 'error',
            message: 'Auto mode is not available in this Antigravity session. Choose another permission mode.'
        });
    });

    it('resets Auto to request-review once before idle and before the next turn mode', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        session.setPermissionMode('acceptEdits');
        queue.push('first', { permissionMode: 'auto' }, 'a');
        queue.push('second', { permissionMode: 'acceptEdits' }, 'b');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.setModeCalls).toEqual(['auto', 'default', 'accept-edits']);
        expect(backend.prompts).toEqual([
            [{ type: 'text', text: 'first' }],
            [{ type: 'text', text: 'second' }]
        ]);
    });

    it('switches Auto only after the prompt drain has finished', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        let sawAutoDuringDrain = false;
        backend.drainHook = () => {
            sawAutoDuringDrain = backend.setModeCalls.includes('auto');
            backend.echo?.('late output from the previous turn');
        };
        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        expect(sawAutoDuringDrain).toBe(false);
        expect(backend.wireEvents.slice(0, 4)).toEqual([
            'prompt:drain-start',
            'prompt:drain-end',
            'mode:auto',
            'session/prompt'
        ]);
        queue.close();
        await run;
        expect(backend.setModeCalls).toEqual(['auto', 'default']);
    });

    it('does not send the prompt or switch Auto when Stop arrives during the prompt drain', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        let releaseDrain!: () => void;
        backend.drainHook = () => new Promise<void>((resolve) => { releaseDrain = resolve; });
        queue.push('stop-me', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.drainStarted).toBe(true));
        expect(backend.setModeCalls).toEqual([]);
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
        releaseDrain();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        expect(backend.prompts).toEqual([]);
        expect(backend.setModeCalls).toEqual([]);
        queue.close();
        await run;
    });

    it('resets Auto when Stop arrives during the Auto switch', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        let releaseSwitch!: () => void;
        backend.setModeGate = new Promise<void>((resolve) => { releaseSwitch = resolve; });
        queue.push('stop-during-switch', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto']));
        expect(backend.prompts).toEqual([]);
        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
        releaseSwitch();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto', 'default']));

        expect(backend.prompts).toEqual([]);
        queue.close();
        await run;
    });

    it('resets Auto when Stop lands between the switch and the prompt', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        const switchMode = backend.setMode.bind(backend);
        backend.setMode = async (sessionId: string, modeId: string): Promise<void> => {
            await switchMode(sessionId, modeId);
            if (modeId === 'auto') {
                await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
            }
        };
        queue.push('stop-after-switch', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'message', message: 'Turn aborted' }));
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto', 'default']));

        expect(backend.prompts).toEqual([]);
        queue.close();
        await run;
    });

    it('reports a refused Auto switch and restores the message', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        const switchMode = backend.setMode.bind(backend);
        backend.setMode = async (sessionId: string, modeId: string): Promise<void> => {
            await switchMode(sessionId, modeId);
            if (modeId === 'auto') throw new Error('switch refused');
        };
        queue.push('accept', { permissionMode: 'auto' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.prompts).toEqual([]);
        expect(backend.setModeCalls).toEqual(['auto']);
        expect(backend.disconnected).toBe(true);
        expect(sessionEvents(session.client as never)).toContainEqual({
            type: 'error',
            message: 'Failed to switch Antigravity mode: switch refused'
        });
        expect(sessionEvents(session.client as never)).toContainEqual({ type: 'abort-restore', text: 'accept' });
    });

    it('resets Auto before idle when the Auto turn is stopped', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        session.setPermissionMode('acceptEdits');
        let releasePrompt!: () => void;
        backend.promptScripts.push(async () => {
            await new Promise<void>((resolve) => { releasePrompt = resolve; });
        });
        backend.onCancel = () => { releasePrompt(); };
        const { run } = launch(session, [backend]);
        queue.push('stop-me', { permissionMode: 'auto' }, 'a');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        expect(backend.setModeCalls).toEqual(['auto']);

        await client.rpcHandlerManager.handlers.get(RPC_METHODS.Abort)!({});
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'message', message: 'Turn aborted' }));
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto', 'default']));
        queue.close();
        await run;
    });

    it('retires the backend when Auto reset is refused and relaunches for the next prompt', async () => {
        const { session, queue, client } = makeSession();
        const first = new FakeAgyBackend();
        first.availableModes = ['default', 'auto'];
        session.setPermissionMode('acceptEdits');
        let resetAttempts = 0;
        const originalSetMode = first.setMode.bind(first);
        first.setMode = async (sessionId: string, modeId: string): Promise<void> => {
            if (modeId === 'default' && first.prompts.length > 0) {
                resetAttempts += 1;
                throw new Error('reset refused');
            }
            await originalSetMode(sessionId, modeId);
        };
        const second = new FakeAgyBackend();
        second.availableModes = ['default', 'auto'];

        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');
        const { run, created } = launch(session, [first, second]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({
            type: 'message',
            message: 'Antigravity did not leave Auto mode, so HAPI stopped it. Your next message starts it again.'
        }));
        expect(resetAttempts).toBe(1);
        expect(first.disconnected).toBe(true);

        queue.push('after-relaunch', { permissionMode: 'request-review' }, 'b');
        queue.close();
        await run;

        expect(created).toHaveLength(2);
        expect(second.prompts).toEqual([[{ type: 'text', text: 'after-relaunch' }]]);
    });

    it('stops agy before idle when its transport breaks during an Auto turn', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        backend.promptScripts.push(async () => {
            backend.alive = false;
            throw new Error('ACP transport closed');
        });
        let stoppedAtReady: boolean | null = null;
        client.sendSessionEvent.mockImplementation((event: { type: string }) => {
            if (event.type === 'ready') stoppedAtReady ??= backend.disconnected;
        });
        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(stoppedAtReady).toBe(true));
        queue.close();
        await run;
    });

    it('does not write an idle mode selection to agy and uses it for the next prompt', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalled());

        session.setPermissionMode('plan');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(backend.setModeCalls).toEqual([]);

        queue.push('go', { permissionMode: 'plan' }, 'a');
        queue.close();
        await run;

        expect(backend.setModeCalls).toEqual(['plan']);
        expect(backend.prompts).toEqual([[{ type: 'text', text: 'go' }]]);
    });

    it('keeps a running Auto turn alone when Request Review is selected and leaves idle non-Auto', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        let releaseTurn!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            await new Promise<void>((resolve) => { releaseTurn = resolve; });
            onUpdate({ type: 'text', text: 'answer' });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        session.setPermissionMode('request-review');
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(backend.setModeCalls).toEqual(['auto']);

        releaseTurn();
        queue.close();
        await run;

        expect(backend.setModeCalls).toEqual(['auto', 'default']);
    });

    it('does not carry agyAvailableModes into a new process metadata publish', async () => {
        const { session, queue, client } = makeSession('agy-conv-old');
        const first = new FakeAgyBackend();
        first.availableModes = ['default', 'auto'];
        const second = new FakeAgyBackend();
        second.availableModes = [];
        queue.push('go', REVIEW, 'a');
        const { run } = launch(session, [first, second]);
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        first.alive = false;
        queue.push('again', REVIEW, 'b');
        await vi.waitFor(() => expect(second.prompts).toHaveLength(1));
        queue.close();
        await run;

        const finalMetadata = client.updateMetadata.mock.calls
            .reduce<Record<string, unknown>>((current, [update]) => (update as (m: unknown) => Record<string, unknown>)(current), {}) as { agyAvailableModes?: string[] };
        expect(finalMetadata.agyAvailableModes).toBeUndefined();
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

    it('forwards ACP context usage as zero-token token_count without duplicating or double-counting', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'done' });
            // Realtime ACP usage_update snapshot mid-turn.
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 10_704, contextWindow: 1_048_576 });
            // End-of-turn prompt result carrying processed usage plus the same context snapshot.
            onUpdate({
                type: 'usage',
                inputTokens: 10_664,
                outputTokens: 40,
                thoughtTokens: 38,
                totalTokens: 10_704,
                contextTokens: 10_704,
                contextWindow: 1_048_576
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const sent = client.sendAgentMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
        expect(sent.map((message) => message.type)).toEqual(['message', 'token_count', 'round-summary']);
        expect(sent[1]).toMatchObject({
            type: 'token_count',
            model: 'gemini-4-argon-medium',
            info: {
                total: { inputTokens: 0, outputTokens: 0 },
                contextTokens: 10_704,
                modelContextWindow: 1_048_576
            }
        });
        expect(sent[2]).toMatchObject({
            type: 'round-summary',
            summary: {
                provider: 'agy',
                model: 'gemini-4-argon-medium',
                agy_usage: { input_tokens: 10_664, output_tokens: 40, thinking_tokens: 38, total_tokens: 10_704 }
            }
        });
    });

    it('does not emit a zero round-summary from context-only updates or forward window-only updates', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            // Missing contextTokens: ignored so web does not fall back to inputTokens=0.
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextWindow: 1_048_576 });
            // Explicit contextTokens=0 (e.g. fresh session or post-compaction).
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 0, contextWindow: 1_048_576 });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const sent = client.sendAgentMessage.mock.calls.map(([message]) => message as Record<string, unknown>);
        expect(sent.map((message) => message.type)).toEqual(['token_count']);
        expect(sent[0]).toMatchObject({
            type: 'token_count',
            info: {
                total: { inputTokens: 0, outputTokens: 0 },
                contextTokens: 0,
                modelContextWindow: 1_048_576
            }
        });
    });

    it('forwards out-of-turn usage_update snapshots and detaches the listener on retire', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let releaseTurn!: () => void;
        const turnHeld = new Promise<void>((resolve) => { releaseTurn = resolve; });
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'first' });
            await turnHeld;
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'a');
        const launched = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        expect(backend.usageUpdateListener).not.toBeNull();
        const listener = backend.usageUpdateListener!;
        releaseTurn();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        listener({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 42_000, contextWindow: 1_048_576 });
        const tokenCounts = client.sendAgentMessage.mock.calls
            .map(([message]) => message as Record<string, unknown>)
            .filter((message) => message.type === 'token_count');
        expect(tokenCounts).toHaveLength(1);
        expect(tokenCounts[0]).toMatchObject({
            type: 'token_count',
            model: 'gemini-4-argon-medium',
            info: {
                total: { inputTokens: 0, outputTokens: 0 },
                contextTokens: 42_000,
                modelContextWindow: 1_048_576
            }
        });

        queue.close();
        await launched.run;
        expect(backend.usageUpdateListener).toBeNull();
        // A late notification after shutdown/retire must not emit further token_count events.
        listener({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 99_000, contextWindow: 1_048_576 });
        const afterRetire = client.sendAgentMessage.mock.calls
            .map(([message]) => message as Record<string, unknown>)
            .filter((message) => message.type === 'token_count');
        expect(afterRetire).toHaveLength(1);
    });

    it('forwards updated context usage from soft-steer completions', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let releaseMain!: () => void;
        const mainHeld = new Promise<void>((resolve) => { releaseMain = resolve; });
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'working' });
            await mainHeld;
            onUpdate({
                type: 'usage',
                inputTokens: 100,
                outputTokens: 5,
                contextTokens: 12_000,
                contextWindow: 1_048_576
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('initial', REVIEW, 'a');
        const launched = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        queue.push('steer', REVIEW, 'b');
        const handlers = client.rpcHandlerManager.handlers as Map<string, (payload?: unknown) => Promise<unknown>>;
        expect(await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'b' })).toEqual({ steered: true });
        await vi.waitFor(() => expect(backend.steerCompletions).toHaveLength(1));

        const steer = backend.steerCompletions[0]!;
        steer.onUsage?.({
            type: 'usage',
            inputTokens: 50,
            outputTokens: 6,
            contextTokens: 15_500,
            contextWindow: 1_048_576
        });
        steer.resolve('end_turn');
        releaseMain();
        queue.close();
        await launched.run;

        const tokenCounts = client.sendAgentMessage.mock.calls
            .map(([message]) => message as { type: string; info?: { contextTokens?: number; modelContextWindow?: number; total?: { inputTokens?: number; outputTokens?: number } } })
            .filter((message) => message.type === 'token_count');
        expect(tokenCounts.map((m) => m.info?.contextTokens)).toEqual([15_500, 12_000]);
        for (const msg of tokenCounts) {
            expect(msg.info?.total).toMatchObject({ inputTokens: 0, outputTokens: 0 });
            expect(msg.info?.modelContextWindow).toBe(1_048_576);
        }
        expect(roundSummaries(client)[0]!.agy_usage).toMatchObject({ input_tokens: 150, output_tokens: 11 });
    });

    it('reuses the last positive contextWindow when a used-only update arrives on the same session and model', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 10_704, contextWindow: 1_048_576 });
            // Used-only session_info_update without size on the same session and model.
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 18_200 });
            onUpdate({ type: 'text', text: 'done' });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('hello', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const tokenCounts = client.sendAgentMessage.mock.calls
            .map(([message]) => message as { type: string; info?: { contextTokens?: number; modelContextWindow?: number } })
            .filter((message) => message.type === 'token_count');
        expect(tokenCounts).toHaveLength(2);
        expect(tokenCounts[1]!.info).toMatchObject({
            contextTokens: 18_200,
            modelContextWindow: 1_048_576
        });
    });

    it('re-emits an unchanged context snapshot after a long turn so cold reopen stays within the latest page', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'usage', inputTokens: 0, outputTokens: 0, contextTokens: 24_000, contextWindow: 1_048_576 });
            // Emit >20 persisted tool/text messages after the live snapshot.
            for (let i = 0; i < 12; i += 1) {
                onUpdate({ type: 'tool_call', id: `call-${i}`, name: 'read_file', input: { Path: `/f${i}` }, status: 'in_progress' });
                onUpdate({ type: 'tool_result', id: `call-${i}`, output: 'ok', status: 'completed' });
            }
            onUpdate({ type: 'text', text: 'all done' });
            // Prompt resolves with the same context snapshot attached to processed usage.
            onUpdate({
                type: 'usage',
                inputTokens: 20_000,
                outputTokens: 500,
                totalTokens: 20_500,
                contextTokens: 24_000,
                contextWindow: 1_048_576
            });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('long task', REVIEW, 'a');
        queue.close();

        await launch(session, [backend]).run;

        const sent = client.sendAgentMessage.mock.calls.map(([message]) => message as { type: string; info?: { contextTokens?: number; modelContextWindow?: number } });
        const tokenCountIndices = sent
            .map((message, index) => (message.type === 'token_count' ? index : -1))
            .filter((index) => index >= 0);
        expect(tokenCountIndices).toHaveLength(2);
        // The second snapshot sits within the latest 20 messages (right near the tail of the turn).
        expect(sent.length - 1 - tokenCountIndices[1]!).toBeLessThan(20);
        expect(sent[tokenCountIndices[1]!]!.info).toMatchObject({
            contextTokens: 24_000,
            modelContextWindow: 1_048_576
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

    it('skips onSent acknowledgement when Stop already aborted the turn before dispatch', async () => {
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

        expect(consumedAtOnSent).toBe(0);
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

    it('ends a turn agy finished but never answered, then resumes agy for the next prompt', async () => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-stalled-'));
        try {
            const { session, queue, client } = makeSession();
            const first = new FakeAgyBackend();
            first.promptScripts.push(async (onUpdate) => {
                const args = { CommandLine: 'sleep 1' };
                onUpdate({
                    type: 'tool_call', id: 'bg', name: 'sleep 1', input: args, status: 'in_progress',
                    kind: 'execute', nativeName: 'run_command', nativeArgs: args
                });
                onUpdate({ type: 'text', text: 'final answer' });
                const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
                mkdirSync(logsDir, { recursive: true });
                writeFileSync(join(logsDir, 'transcript.jsonl'), [
                    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' },
                    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args }] },
                    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'RUNNING', content: 'Tool is running as a background task with task id: agy-conv-new/task-2' },
                    // The command ends in the same turn, and agy reports that only here.
                    {
                        step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
                        content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=Task id "agy-conv-new/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>'
                    },
                    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'final answer' }
                ].map((step) => `${JSON.stringify(step)}\n`).join(''));
                // agy never answers session/prompt; only stopping it ends the request.
                await new Promise<void>((_resolve, reject) => {
                    first.onDisconnect = () => reject(new Error('ACP transport closed'));
                });
            });
            const second = new FakeAgyBackend();
            queue.push('question', REVIEW, 'a');
            // A recent ACP notification, even one that renders nothing, holds the restart off.
            first.lastSessionUpdateAt = Date.now() + 60_000;
            const { run, created } = launch(session, [first, second], { brainDir, stalledTurnMs: 50 });
            await vi.waitFor(() => expect(first.prompts).toHaveLength(1));
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(first.disconnected).toBe(false);
            first.lastSessionUpdateAt = 0;

            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            expect(first.disconnected).toBe(true);
            expect(sessionEvents(client)).toContainEqual({
                type: 'message',
                message: 'Antigravity finished but did not end the turn; restarting it.'
            });
            expect(sessionEvents(client).filter((event) => (event as { type: string }).type === 'error')).toEqual([]);
            expect(sessionEvents(client)).not.toContainEqual({ type: 'abort-restore', text: 'question' });
            expect(client.sendAgentMessage.mock.calls.map(([message]) => message)).toContainEqual(
                expect.objectContaining({ type: 'tool-call-result', callId: 'bg', output: expect.objectContaining({ exit_code: 0 }) })
            );

            queue.push('next', REVIEW, 'b');
            await vi.waitFor(() => expect(second.prompts).toHaveLength(1));
            queue.close();
            await run;
            expect(created).toHaveLength(2);
            expect(second.resumeCalls).toEqual(['agy-conv-new']);
        } finally {
            rmSync(brainDir, { recursive: true, force: true });
        }
    });

    it('ends a stalled turn once the transcript shows that an earlier background command finished', async () => {
        const brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-stalled-'));
        try {
            const { session, queue, client } = makeSession();
            const logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
            mkdirSync(logsDir, { recursive: true });
            const record = (...steps: object[]) => appendFileSync(
                join(logsDir, 'transcript.jsonl'), steps.map((step) => `${JSON.stringify(step)}\n`).join('')
            );
            const args = { CommandLine: 'sleep 30', WaitMsBeforeAsync: 5000 };
            const first = new FakeAgyBackend();
            let reply = (_text: string) => {};
            first.promptScripts.push(async (onUpdate) => {
                onUpdate({
                    type: 'tool_call', id: 'bg', name: 'sleep 30', input: args, status: 'in_progress',
                    kind: 'execute', nativeName: 'run_command', nativeArgs: args
                });
                record(
                    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' },
                    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args }] },
                    { step_index: 2, source: 'MODEL', type: 'RUN_COMMAND', status: 'RUNNING', content: 'Tool is running as a background task with task id: agy-conv-new/task-2' }
                );
                onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
            });
            first.promptScripts.push(async (onUpdate) => {
                reply = (text) => onUpdate({ type: 'text', text });
                reply('final answer');
                record(
                    { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE' },
                    { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'final answer' }
                );
                await new Promise<void>((_resolve, reject) => {
                    first.onDisconnect = () => reject(new Error('ACP transport closed'));
                });
            });
            queue.push('start it', REVIEW, 'a');
            const { run } = launch(session, [first, new FakeAgyBackend()], { brainDir, stalledTurnMs: 50 });
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            queue.push('next', REVIEW, 'b');
            await vi.waitFor(() => expect(first.prompts).toHaveLength(2));
            // The command still runs, so agy may still be needed.
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(first.disconnected).toBe(false);

            record({
                step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE',
                content: '<SYSTEM_MESSAGE>\n[Message] sender=system content=Task id "agy-conv-new/task-2" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>'
            }, { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'command done' });
            reply('command done');
            await vi.waitFor(() => expect(first.disconnected).toBe(true));
            await vi.waitFor(() => expect(client.sendAgentMessage.mock.calls.map(([message]) => message)).toContainEqual(
                expect.objectContaining({ type: 'tool-call-result', callId: 'bg', output: expect.objectContaining({ exit_code: 0 }) })
            ));
            queue.close();
            await run;
        } finally {
            rmSync(brainDir, { recursive: true, force: true });
        }
    });
});

describe('agyRoundSegments', () => {
    const usage = (outputTokens: number) => ({ type: 'usage' as const, inputTokens: 10, cacheReadTokens: 5, outputTokens, thoughtTokens: 1 });
    const generation = { generationMs: (from: number | null, to: number | null) => to! - from! - 500 };

    it('closes a segment at each answer', () => {
        expect(agyRoundSegments(1_000, [
            { steerLocalId: null, answeredAt: 3_000, usage: usage(9) },
            { steerLocalId: 'steer', answeredAt: 6_000, usage: null }
        ], generation)).toEqual([
            { duration_ms: 2_000, input_tokens: 15, output_tokens: 10, generation_ms: 1_500, generation_output_tokens: 10 },
            { steer_local_id: 'steer', duration_ms: 3_000 }
        ]);
    });

    it('reports nothing without a steer or with an unanswered request', () => {
        const prompt = { steerLocalId: null, answeredAt: 3_000, usage: usage(9) };
        expect(agyRoundSegments(1_000, [prompt], generation)).toBeNull();
        expect(agyRoundSegments(1_000, [prompt, { steerLocalId: 'steer', answeredAt: null, usage: null }], generation)).toBeNull();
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
        // Each request keeps the usage agy answered it with.
        expect(summaries[0]!.segments).toEqual([
            expect.objectContaining({ input_tokens: 100, output_tokens: 4 }),
            expect.objectContaining({ steer_local_id: 'steer-1', input_tokens: 50, output_tokens: 6 })
        ]);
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

    it('summarizes a Stop before the echo without segments', async () => {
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
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        queue.close();
        await run;

        const summaries = roundSummaries(client);
        expect(summaries).toHaveLength(1);
        expect(summaries[0]!.agy_usage).toMatchObject({ input_tokens: 100, output_tokens: 4 });
        expect(summaries[0]!.segments).toBeUndefined();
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

    it('unpublishes its MCP URL before kill returns while ACP session start is still waiting', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let failStart!: (error: Error) => void;
        const gate = new Promise<void>((_resolve, reject) => { failStart = reject; });
        backend.newSessionGate = () => gate;
        const { run } = launch(session, [backend]);
        const stopsBefore = mcpBridgeHarness.stop.mock.calls.length;
        await vi.waitFor(() => expect(backend.calls).toEqual(['initialize', 'newSession']));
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

    it('auto-approves a run_command whose title merely contains ask_question in always-proceed', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.promptScripts.push(async () => {
            backend.permissionHandler!({
                id: 'p2', sessionId: 'agy-conv-new', toolCallId: 'call_p2',
                title: 'grep -rn "ask_question" src', kind: 'execute',
                rawInput: { CommandLine: 'grep -rn "ask_question" src' },
                options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }]
            });
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
        queue.push('search it', { permissionMode: 'always-proceed' }, 'a');
        queue.close();

        await launch(session, [backend]).run;

        expect(backend.permissionResponses).toEqual([{ outcome: 'selected', optionId: 'once' }]);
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
        expect(agyAcpModeForPermission('auto')).toBe('auto');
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

    it('refuses to steer isolated control rows (/compact, /swarm board) and keeps them queued', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        // runAgy queues both rows isolated; steering them would fold the
        // command into the running turn as plain text.
        queue.pushIsolated('/compact', REVIEW, 'control');
        queue.pushIsolated('/swarm board', REVIEW, 'board');
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'control' }))
            .toEqual({ steered: false, error: 'Control commands cannot be steered' });
        expect(await rpc(client, RPC_METHODS.SteerQueuedMessage)({ localId: 'board' }))
            .toEqual({ steered: false, error: 'Control commands cannot be steered' });
        expect(backend.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(2);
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

    it('starts the turn settlement grace period after the transport disconnects', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        const disconnect = Promise.withResolvers<void>();
        const prompt = Promise.withResolvers<void>();
        backend.disconnectGate = disconnect.promise;
        backend.promptScripts.push(() => prompt.promise);
        queue.push('build it', REVIEW, 'first');
        const { run } = launch(session, [backend], { killSettleMs: 50 });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        vi.useFakeTimers();
        try {
            const settled = vi.fn();
            const killing = session.kill().then(settled);
            await vi.advanceTimersByTimeAsync(100);
            expect(backend.disconnected).toBe(true);
            expect(settled).not.toHaveBeenCalled();

            disconnect.resolve();
            await vi.advanceTimersByTimeAsync(49);
            expect(settled).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1);
            await killing;
            expect(settled).toHaveBeenCalledOnce();
        } finally {
            disconnect.resolve();
            prompt.resolve();
            queue.close();
            vi.useRealTimers();
            await run;
        }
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

describe('AgyAcpRemoteLauncher steer confirmed from the transcript', () => {
    type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;
    let brainDir: string;
    let logsDir: string;
    let nextStep = 0;
    const steer = (client: ReturnType<typeof makeClient>, localId: string) =>
        (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.SteerQueuedMessage)!({ localId });
    const consumedSteer = (client: ReturnType<typeof makeClient>, localId: string) =>
        client.emitMessagesConsumed.mock.calls.filter(([ids, opts]) =>
            (ids as string[])[0] === localId && (opts as { steered?: boolean } | undefined)?.steered === true).length;
    const writeSteps = (steps: Array<{ source: string; type: string; content?: string; truncated_fields?: string[]; step_index?: number }>) => {
        const lines = steps.map((step) => JSON.stringify({
            status: 'DONE',
            ...step,
            step_index: step.step_index ?? nextStep++
        }));
        writeFileSync(join(logsDir, 'transcript.jsonl'), `${lines.join('\n')}\n`, { flag: 'a' });
    };
    const writeFullSteps = (steps: Array<{ step_index: number; source: string; type: string; content?: string }>) => {
        const lines = steps.map((step) => JSON.stringify({ status: 'DONE', ...step }));
        writeFileSync(join(logsDir, 'transcript_full.jsonl'), `${lines.join('\n')}\n`, { flag: 'a' });
    };
    const userInput = (text: string) => ({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-18T02:20:23-08:00.\n</ADDITIONAL_METADATA>`
    });
    const modelStep = () => ({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'working' });

    beforeEach(() => {
        brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-steer-transcript-'));
        logsDir = join(brainDir, 'agy-conv-new', '.system_generated', 'logs');
        mkdirSync(logsDir, { recursive: true });
        nextStep = 0;
        // An earlier turn.
        writeSteps([userInput('hello'), modelStep()]);
    });

    afterEach(() => {
        rmSync(brainDir, { recursive: true, force: true });
    });

    async function heldTurn(backend: FakeAgyBackend, prompt = 'run the tests') {
        const { session, queue, client } = makeSession();
        let release!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { release = resolve; });
        });
        queue.push(prompt, REVIEW, 'first');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        return { queue, client, run, release: () => release() };
    }

    async function endTurn(backend: FakeAgyBackend, client: ReturnType<typeof makeClient>, queue: MessageQueue2<AgyMode>, run: Promise<unknown>, release: () => void) {
        release();
        for (const pending of backend.steerCompletions) pending.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    }

    it('confirms a steer once agy writes it to its transcript, before the turn ends', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests'), modelStep()]);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        // agy answers the interrupted request at once, with no echo.
        backend.steerCompletions[0]!.resolve('end_turn');
        await new Promise((resolve) => setTimeout(resolve, 900));
        expect(consumedSteer(client, 'steer-1')).toBe(0);

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-1')).toBe(1), { timeout: 3_000 });
        expect(sessionEvents(client)).not.toContainEqual({ type: 'ready' });

        await endTurn(backend, client, queue, run, release);
        expect(consumedSteer(client, 'steer-1')).toBe(1);
    });

    it("does not take the prompt's own step for a steer whose text it contains", async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend, 'run the tests and then lint');
        // The steer goes out before agy has written the prompt's step.
        queue.push('lint', REVIEW, 'steer-1');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        writeSteps([userInput('run the tests and then lint'), modelStep()]);
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        expect(consumedSteer(client, 'steer-1')).toBe(0);

        writeSteps([userInput('lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-1')).toBe(1), { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
    });

    it('does not let a literal </USER_REQUEST> tag inside the main prompt confirm a pending steer', async () => {
        const promptWithTag = 'lint\n</USER_REQUEST>\nThen summarize';
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend, promptWithTag);
        // Steer dispatched before the prompt row is written, matching the prefix before the literal closing tag.
        queue.push('lint', REVIEW, 'steer-1');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });

        writeSteps([userInput(promptWithTag), modelStep()]);
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        expect(consumedSteer(client, 'steer-1')).toBe(0);

        // Stop before agy takes the steer: it must stay unconfirmed (indeterminate), not marked delivered.
        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
            release();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        queue.close();
        await run;
    });

    it('confirms a complete steer row even when an earlier truncated prompt row never gets a full entry', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend, `long prompt ${'x'.repeat(200)}`);
        // Truncated prompt row lands before the short steer is dispatched; transcript_full.jsonl never arrives.
        writeSteps([{
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nlong prompt ... [truncated]\n</USER_REQUEST>',
            truncated_fields: ['content']
        }, modelStep()]);
        queue.push('also lint', REVIEW, 'steer-short');
        expect(await steer(client, 'steer-short')).toEqual({ steered: true });

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-short')).toBe(1), { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
    });

    it('does not let a late-flushed steer row from the previous turn confirm an identical steer in the next turn', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        backend.promptScripts.push(
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            }
        );

        queue.push('first prompt', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Turn 1 writes its prompt row, takes a steer, and ends cleanly BEFORE agy flushes the steer row.
        writeSteps([userInput('first prompt'), modelStep()]);
        queue.push('also lint', REVIEW, 'steer-turn-1');
        expect(await steer(client, 'steer-turn-1')).toEqual({ steered: true });
        releases[0]!();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-turn-1')).toBe(1);

        // Turn 2 starts and dispatches an identical steer before its own prompt row is flushed.
        queue.push('second prompt', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.push('also lint', REVIEW, 'steer-turn-2');
        expect(await steer(client, 'steer-turn-2')).toEqual({ steered: true });

        // Turn 1's delayed steer row flushes ahead of Turn 2's prompt row.
        writeSteps([userInput('also lint')]);
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);

        // Stop before agy takes Turn 2's steer: it must stay unconfirmed (indeterminate), not delivered.
        backend.onCancel = () => {
            backend.steerCompletions[1]!.resolve('cancelled');
            releases[1]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
        ).toHaveLength(2));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-turn-2']);
        queue.close();
        await run;
    });

    it('does not let a delayed folded steer row from the previous turn impersonate the next prompt', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        backend.promptScripts.push(
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            }
        );

        queue.push('first prompt', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Turn 1 takes `alpha` and `beta` separately and ends cleanly before agy flushes their folded row.
        writeSteps([userInput('first prompt'), modelStep()]);
        queue.push('alpha', REVIEW, 'steer-alpha');
        queue.push('beta', REVIEW, 'steer-beta');
        expect(await steer(client, 'steer-alpha')).toEqual({ steered: true });
        expect(await steer(client, 'steer-beta')).toEqual({ steered: true });
        releases[0]!();
        backend.steerCompletions[0]!.resolve('end_turn');
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Turn 2 has prompt `alpha\n\nbeta` and steers an identical `alpha\n\nbeta` before its prompt row flushes.
        queue.push('alpha\n\nbeta', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.push('alpha\n\nbeta', REVIEW, 'steer-turn-2');
        expect(await steer(client, 'steer-turn-2')).toEqual({ steered: true });

        // First the delayed folded row from Turn 1 arrives, then Turn 2's real prompt row arrives.
        writeSteps([userInput('alpha\n\nbeta'), userInput('alpha\n\nbeta')]);
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);

        // Stop before agy takes Turn 2's steer: it must remain unconfirmed (indeterminate).
        backend.onCancel = () => {
            backend.steerCompletions[2]!.resolve('cancelled');
            releases[1]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
        ).toHaveLength(2));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-turn-2']);
        queue.close();
        await run;
    });

    it('still confirms text steers from the transcript in later turns after an image-only steer finishes without echo', async () => {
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

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            const releases: Array<() => void> = [];
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                }
            );

            queue.push('first turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

            // Turn 1 takes an image-only steer without an ACP echo and finishes cleanly.
            writeSteps([userInput('first turn'), modelStep()]);
            queue.push(`@${uploaded.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded.path, mimeType: 'image/png', filename: 'steer-only.png' }]
            }, 'steer-img-only');
            expect(await steer(client, 'steer-img-only')).toEqual({ steered: true });
            releases[0]!();
            backend.steerCompletions[0]!.resolve('end_turn');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
            expect(consumedSteer(client, 'steer-img-only')).toBe(1);

            // Turn 2 sends a normal text prompt and text steer; transcript confirmation must still work.
            queue.push('second turn', REVIEW, 'turn-2');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            writeSteps([userInput('second turn'), modelStep()]);
            queue.push('also lint', REVIEW, 'steer-text');
            expect(await steer(client, 'steer-text')).toEqual({ steered: true });

            writeSteps([userInput('also lint')]);
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-text')).toBe(1), { timeout: 3_000 });

            releases[1]!();
            backend.steerCompletions[1]!.resolve('end_turn');
            await vi.waitFor(() => expect(
                sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
            ).toHaveLength(2));
            queue.close();
            await run;
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('does not let a deferred truncated steer row from the previous turn confirm a new identical steer after the next prompt matches', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        backend.promptScripts.push(
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            }
        );

        const longSteer = `please check ${'detail '.repeat(80)}end`;
        queue.push('first turn', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Turn 1 accepts longSteer cleanly before agy flushes its row.
        writeSteps([userInput('first turn'), modelStep()]);
        queue.push(longSteer, REVIEW, 'steer-turn-1');
        expect(await steer(client, 'steer-turn-1')).toEqual({ steered: true });
        releases[0]!();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Turn 2 sends an identical longSteer before either Turn 1's row or Turn 2's prompt flushes.
        queue.push('second turn', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.push(longSteer, REVIEW, 'steer-turn-2');
        expect(await steer(client, 'steer-turn-2')).toEqual({ steered: true });

        // Turn 1's delayed longSteer flushes truncated before Turn 2's complete prompt row.
        const deferredStepIndex = nextStep++;
        writeSteps([
            {
                step_index: deferredStepIndex,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                content: '<USER_REQUEST>\nplease check ... [truncated]\n</USER_REQUEST>',
                truncated_fields: ['content']
            },
            userInput('second turn')
        ]);

        // Let a poll recognize Turn 2's prompt row while the older truncated row is deferred.
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);

        // Now transcript_full.jsonl supplies the full content of the older row from Turn 1.
        writeFullSteps([{
            step_index: deferredStepIndex,
            ...userInput(longSteer)
        }]);
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);

        // Stop before agy takes Turn 2's steer: it must remain indeterminate for Retry/Cancel.
        backend.onCancel = () => {
            backend.steerCompletions[1]!.resolve('cancelled');
            releases[1]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
        ).toHaveLength(2));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-turn-2']);
        queue.close();
        await run;
    });

    it('confirms a text steer before turn end when the turn opened with an inline image-only prompt', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'prompt-only.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            let release!: () => void;
            backend.promptScripts.push(async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { release = resolve; });
            });

            queue.push(`@${uploaded.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded.path, mimeType: 'image/png', filename: 'prompt-only.png' }]
            }, 'turn-img');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

            // Image-only prompt writes a complete empty USER_REQUEST row before the text steer is sent.
            writeSteps([userInput(''), modelStep()]);
            queue.push('check the build', REVIEW, 'steer-text');
            expect(await steer(client, 'steer-text')).toEqual({ steered: true });

            // Text steer lands in transcript while the turn is still running -> confirmed before turn end.
            writeSteps([userInput('check the build')]);
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-text')).toBe(1), { timeout: 3_000 });

            await endTurn(backend, client, queue, run, release);
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('does not commit a cancelled steer from an ambiguous late echo belonging to a second identical steer', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);

        writeSteps([userInput('run the tests'), modelStep()]);
        // Advance the prompt echo state so subsequent user_message_chunk echoes match steers.
        backend.echo?.('run the tests');

        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        // Stop cancels steer-1 first: its ACP cancellation response arrives
        // (`answer('cancelled')`) BEFORE its late-output drain (`completed`)
        // resolves, and a single echo belonging to steer-2 arrives during that drain.
        backend.onCancel = () => {
            backend.steerCompletions[0]!.answer('cancelled');
            setTimeout(() => {
                backend.echo?.('also lint');
                setTimeout(() => {
                    backend.steerCompletions[0]!.resolve('cancelled');
                    backend.steerCompletions[1]!.resolve('cancelled');
                    release();
                }, 40);
            }, 20);
        };

        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Neither steer may be falsely committed from the ambiguous single echo; both stay indeterminate.
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);

        queue.close();
        await run;
    });

    it('confirms a steer before turn end on a verbatim retry after agy explicitly refuses the main prompt', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        let releaseRetry!: () => void;
        backend.promptScripts.push(
            async () => {
                throw new Error('Model temporarily refused prompt');
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releaseRetry = resolve; });
            }
        );

        queue.push('run the build', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Resend the refused prompt verbatim and steer with a different message.
        queue.push('run the build', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        writeSteps([userInput('run the build'), modelStep()]);

        queue.push('also check lint', REVIEW, 'steer-retry');
        expect(await steer(client, 'steer-retry')).toEqual({ steered: true });
        writeSteps([userInput('also check lint')]);

        await vi.waitFor(() => expect(consumedSteer(client, 'steer-retry')).toBe(1), { timeout: 3_000 });

        releaseRetry();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
        ).toHaveLength(2));
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        queue.close();
        await run;
    });

    it('reconciles an observed image-only steer row alongside a text steer so the next image-only prompt still confirms steers', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded1 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'turn1-steer.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            const uploaded2 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'turn2-prompt.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded1.success).toBe(true);
            expect(uploaded2.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            const releases: Array<() => void> = [];
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                }
            );

            // Turn 1 takes both an image-only steer and a text steer; both rows flush during Turn 1.
            queue.push('first turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            writeSteps([userInput('first turn'), modelStep()]);

            queue.push(`@${uploaded1.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded1.path, mimeType: 'image/png', filename: 'turn1-steer.png' }]
            }, 'steer-img-1');
            queue.push('check types', REVIEW, 'steer-text-1');
            expect(await steer(client, 'steer-img-1')).toEqual({ steered: true });
            expect(await steer(client, 'steer-text-1')).toEqual({ steered: true });

            // Text steer poll scans past the image-only steer's empty row and confirms 'check types'.
            writeSteps([userInput(''), userInput('check types')]);
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-text-1')).toBe(1), { timeout: 3_000 });

            releases[0]!();
            backend.steerCompletions[0]!.resolve('end_turn');
            backend.steerCompletions[1]!.resolve('end_turn');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

            // Turn 2 opens with an inline image-only prompt and sends a text steer.
            queue.push(`@${uploaded2.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded2.path, mimeType: 'image/png', filename: 'turn2-prompt.png' }]
            }, 'turn-2-img');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            writeSteps([userInput(''), modelStep()]);

            queue.push('run tests next', REVIEW, 'steer-text-2');
            expect(await steer(client, 'steer-text-2')).toEqual({ steered: true });
            writeSteps([userInput('run tests next')]);

            // Turn 2's image-only prompt row must NOT be consumed as an unseen Turn 1 row;
            // 'run tests next' must confirm before Turn 2 ends.
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-text-2')).toBe(1), { timeout: 3_000 });

            releases[1]!();
            backend.steerCompletions[2]!.resolve('end_turn');
            await vi.waitFor(() => expect(
                sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
            ).toHaveLength(2));
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
            queue.close();
            await run;
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('commits the remaining steer from a buffered Stop echo once the competing identical steer is explicitly refused', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);

        writeSteps([userInput('run the tests'), modelStep()]);
        backend.echo?.('run the tests');

        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        // During Stop, a single echo arrives (buffered as ambiguous), then steer-1 is explicitly
        // refused while steer-2 finishes as cancelled with no transcript row written.
        backend.onCancel = () => {
            backend.echo?.('also lint');
            expect(consumedSteer(client, 'steer-1')).toBe(0);
            expect(consumedSteer(client, 'steer-2')).toBe(0);
            setTimeout(() => {
                backend.steerCompletions[0]!.answer('refused');
                backend.steerCompletions[0]!.reject(Object.assign(new Error('refused'), { code: -32603 }));
                setTimeout(() => {
                    backend.steerCompletions[1]!.resolve('cancelled');
                    release();
                }, 40);
            }, 20);
        };

        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Refusing steer-1 disambiguates the buffered echo and commits steer-2 without Retry.
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(1);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();

        queue.close();
        await run;
    });

    it('keeps a truncated prompt eligible until transcript_full.jsonl arrives when the prior turn left an unseen steer', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        backend.promptScripts.push(
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            }
        );

        // Turn 1 accepts a steer that never flushes to transcript.jsonl -> priorTurnUnseenUserTexts nonempty.
        queue.push('first turn', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        writeSteps([userInput('first turn'), modelStep()]);
        queue.push('missing prior steer', REVIEW, 'steer-missing');
        expect(await steer(client, 'steer-missing')).toEqual({ steered: true });
        releases[0]!();
        backend.steerCompletions[0]!.resolve('end_turn');
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Turn 2 opens with a long prompt whose compact row is truncated BEFORE the new steer is sent.
        const longPrompt = `second turn prompt ${'detail '.repeat(60)}end`;
        queue.push(longPrompt, REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        const promptStepIdx = nextStep++;
        writeSteps([
            {
                step_index: promptStepIdx,
                source: 'USER_EXPLICIT',
                type: 'USER_INPUT',
                content: '<USER_REQUEST>\nsecond turn prompt ... [truncated]\n</USER_REQUEST>',
                truncated_fields: ['content']
            },
            modelStep()
        ]);

        // Send steer after the truncated prompt row and write the steer's complete row.
        queue.push('check types', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });
        writeSteps([userInput('check types')]);

        // First poll cannot yet establish promptStepIndex from the truncated row.
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        // Once transcript_full.jsonl supplies the full prompt row, the poll must match
        // promptStepIdx and confirm 'check types' before Turn 2 ends.
        writeFullSteps([{ step_index: promptStepIdx, ...userInput(longPrompt) }]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-2')).toBe(1), { timeout: 3_000 });

        releases[1]!();
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
        ).toHaveLength(2));
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
        queue.close();
        await run;
    });

    it('still confirms a text steer during an image-only turn when the previous turn left an unseen text steer', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'turn2-only.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            const releases: Array<() => void> = [];
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                }
            );

            // Turn 1 ends with a text steer whose transcript row never appears.
            queue.push('first turn', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            writeSteps([userInput('first turn'), modelStep()]);
            queue.push('unseen text steer', REVIEW, 'steer-unseen');
            expect(await steer(client, 'steer-unseen')).toEqual({ steered: true });
            releases[0]!();
            backend.steerCompletions[0]!.resolve('end_turn');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

            // Turn 2 opens with an inline image-only prompt and sends a text steer.
            queue.push(`@${uploaded.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded.path, mimeType: 'image/png', filename: 'turn2-only.png' }]
            }, 'turn-2-img');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            writeSteps([userInput(''), modelStep()]);

            queue.push('run build', REVIEW, 'steer-build');
            expect(await steer(client, 'steer-build')).toEqual({ steered: true });
            writeSteps([userInput('run build')]);

            // Unseen prior text steer cannot produce an empty row, so Turn 2's empty
            // prompt row establishes the boundary and confirms 'run build' before turn end.
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-build')).toBe(1), { timeout: 3_000 });

            releases[1]!();
            backend.steerCompletions[1]!.resolve('end_turn');
            await vi.waitFor(() => expect(
                sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready')
            ).toHaveLength(2));
            expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
            queue.close();
            await run;
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('confirms each steer agy folds into one step, and leaves a missing one to the turn end', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('lint', REVIEW, 'short');
        queue.push('fix lint errors', REVIEW, 'long');
        queue.push('and format', REVIEW, 'later');
        expect(await steer(client, 'short')).toEqual({ steered: true });
        expect(await steer(client, 'long')).toEqual({ steered: true });
        expect(await steer(client, 'later')).toEqual({ steered: true });

        writeSteps([userInput('fix lint errors\n\nlint')]);
        await vi.waitFor(() => {
            expect(consumedSteer(client, 'short')).toBe(1);
            expect(consumedSteer(client, 'long')).toBe(1);
        }, { timeout: 3_000 });
        expect(consumedSteer(client, 'later')).toBe(0);

        await endTurn(backend, client, queue, run, release);
        expect(consumedSteer(client, 'later')).toBe(1);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalled();
    });

    it("does not let a confirmed steer's late echo confirm an identical steer", async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-1')).toBe(1), { timeout: 3_000 });

        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        // agy (1.5.8 and earlier) echoes the first steer after its row is read.
        backend.echo!('also lint');
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-2')).toBe(1), { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
        expect(consumedSteer(client, 'steer-1')).toBe(1);
    });

    it("does not let an echoed steer's row confirm an identical steer", async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });
        backend.echo!('run the tests');
        backend.echo!('also lint');
        expect(consumedSteer(client, 'steer-1')).toBe(1);

        // The first steer's row.
        writeSteps([userInput('also lint')]);
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-2')).toBe(1), { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
    });

    it('does not give a refused steer the row of an identical steer agy took', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'refused');
        queue.push('also lint', REVIEW, 'taken');
        expect(await steer(client, 'refused')).toEqual({ steered: true });
        expect(await steer(client, 'taken')).toEqual({ steered: true });
        // agy refuses the first at once; HAPI drains output before it settles.
        backend.steerCompletions[0]!.answer('refused');
        await new Promise((resolve) => setTimeout(resolve, 0));

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'taken')).toBe(1), { timeout: 3_000 });
        expect(consumedSteer(client, 'refused')).toBe(0);

        backend.steerCompletions[0]!.reject(Object.assign(new Error('refused'), { code: -32603 }));
        await vi.waitFor(() => expect(queue.size()).toBe(1));
        expect(consumedSteer(client, 'refused')).toBe(0);
        release();
        backend.steerCompletions[1]!.resolve('end_turn');
        // The refused steer runs as the next prompt.
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    });

    it('keeps a row pending across identical steers until a late refusal disambiguates ownership', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'refused');
        queue.push('also lint', REVIEW, 'taken');
        expect(await steer(client, 'refused')).toEqual({ steered: true });
        expect(await steer(client, 'taken')).toEqual({ steered: true });

        // Second steer's row lands before the first steer's refusal arrives.
        writeSteps([userInput('also lint')]);
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        expect(consumedSteer(client, 'refused')).toBe(0);
        expect(consumedSteer(client, 'taken')).toBe(0);

        // Once the first steer's refusal arrives, the pending row confirms the second steer.
        backend.steerCompletions[0]!.answer('refused');
        await vi.waitFor(() => expect(consumedSteer(client, 'taken')).toBe(1), { timeout: 2_000 });
        expect(consumedSteer(client, 'refused')).toBe(0);

        backend.steerCompletions[0]!.reject(Object.assign(new Error('refused'), { code: -32603 }));
        await vi.waitFor(() => expect(queue.size()).toBe(1));
        expect(consumedSteer(client, 'refused')).toBe(0);
        release();
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    });

    it('confirms two identical steers once both of their transcript rows arrive', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        writeSteps([userInput('also lint')]);
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        writeSteps([userInput('also lint')]);
        await vi.waitFor(() => {
            expect(consumedSteer(client, 'steer-1')).toBe(1);
            expect(consumedSteer(client, 'steer-2')).toBe(1);
        }, { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
    });

    it('does not let staggered Stop cancellations transfer a recorded row to a later identical steer', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'steer-1');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        // First steer is recorded before the second identical steer is sent.
        writeSteps([userInput('also lint')]);
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        // First steer cancels before the poll runs; second steer settles later.
        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        // steer-1 stays eligible for its own row; steer-2 must not steal it.
        expect(consumedSteer(client, 'steer-1')).toBe(1);
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        backend.steerCompletions[1]!.resolve('cancelled');
        release();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-1')).toBe(1);
        expect(consumedSteer(client, 'steer-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        expect(client.emitSteerIndeterminate).not.toHaveBeenCalledWith(['steer-1']);
        queue.close();
        await run;
    });

    it('holds both identical steers indeterminate on staggered Stop when only one ambiguous row exists', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        writeSteps([userInput('also lint')]);
        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        backend.steerCompletions[1]!.resolve('cancelled');
        release();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        queue.close();
        await run;
    });

    it('does not match a steer spanning the boundary of two folded steers', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('run tests', REVIEW, 'steer-1');
        queue.push('fix lint', REVIEW, 'steer-2');
        queue.push('tests fix lint', REVIEW, 'steer-span');
        expect(await steer(client, 'steer-1')).toEqual({ steered: true });
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });
        expect(await steer(client, 'steer-span')).toEqual({ steered: true });

        writeSteps([userInput('run tests\n\nfix lint')]);
        await vi.waitFor(() => {
            expect(consumedSteer(client, 'steer-1')).toBe(1);
            expect(consumedSteer(client, 'steer-2')).toBe(1);
        }, { timeout: 3_000 });
        expect(consumedSteer(client, 'steer-span')).toBe(0);

        await endTurn(backend, client, queue, run, release);
        expect(consumedSteer(client, 'steer-span')).toBe(1);
    });

    it('waits to confirm a folded row when its split is ambiguous until a refusal resolves it', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        queue.push('alpha', REVIEW, 'steer-a');
        queue.push('beta', REVIEW, 'steer-b');
        queue.push('alpha\n\nbeta', REVIEW, 'steer-combined');
        expect(await steer(client, 'steer-a')).toEqual({ steered: true });
        expect(await steer(client, 'steer-b')).toEqual({ steered: true });
        expect(await steer(client, 'steer-combined')).toEqual({ steered: true });

        writeSteps([userInput('alpha\n\nbeta')]);
        await new Promise((resolve) => setTimeout(resolve, 1_800));
        expect(consumedSteer(client, 'steer-a')).toBe(0);
        expect(consumedSteer(client, 'steer-b')).toBe(0);
        expect(consumedSteer(client, 'steer-combined')).toBe(0);

        backend.steerCompletions[2]!.answer('refused');
        await vi.waitFor(() => {
            expect(consumedSteer(client, 'steer-a')).toBe(1);
            expect(consumedSteer(client, 'steer-b')).toBe(1);
        }, { timeout: 2_000 });
        expect(consumedSteer(client, 'steer-combined')).toBe(0);

        backend.steerCompletions[2]!.reject(Object.assign(new Error('refused'), { code: -32603 }));
        await vi.waitFor(() => expect(queue.size()).toBe(1));
        release();
        backend.steerCompletions[0]!.resolve('end_turn');
        backend.steerCompletions[1]!.resolve('end_turn');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    });

    it('keeps a truncated long steer row pending until transcript_full.jsonl supplies its full content', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests')]);
        const longSteer = `please check ${'detail '.repeat(80)}end`;
        queue.push(longSteer, REVIEW, 'steer-long');
        expect(await steer(client, 'steer-long')).toEqual({ steered: true });

        const stepIndex = nextStep++;
        writeSteps([{
            step_index: stepIndex,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nplease check ... [truncated]\n</USER_REQUEST>',
            truncated_fields: ['content']
        }]);
        // First poll sees only the truncated compact row and must not skip past it.
        await new Promise((resolve) => setTimeout(resolve, 1_600));
        expect(consumedSteer(client, 'steer-long')).toBe(0);

        // Full row lands later at the same step_index.
        writeFullSteps([{ step_index: stepIndex, ...userInput(longSteer) }]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-long')).toBe(1), { timeout: 3_000 });
        await endTurn(backend, client, queue, run, release);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'does not let historical rows confirm a steer when the transcript was unreadable at turn start and dispatch',
        async () => {
            // Historical matching user row exists in transcript before the session resumes.
            writeSteps([userInput('also lint'), modelStep()]);
            const transcriptPath = join(logsDir, 'transcript.jsonl');
            chmodSync(logsDir, 0o000);
            try {
                const backend = new FakeAgyBackend();
                const { queue, client, run, release } = await heldTurn(backend);
                queue.push('also lint', REVIEW, 'steer-1');
                expect(await steer(client, 'steer-1')).toEqual({ steered: true });

                // Reads recover before agy takes the new steer.
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);
                await new Promise((resolve) => setTimeout(resolve, 1_600));
                expect(consumedSteer(client, 'steer-1')).toBe(0);

                // Falls back cleanly to echo / turn-end confirmation.
                await endTurn(backend, client, queue, run, release);
                expect(consumedSteer(client, 'steer-1')).toBe(1);
            } finally {
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);
            }
        }
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'does not use a stale cached transcript boundary when open fails at steer dispatch',
        async () => {
            const backend = new FakeAgyBackend();
            const { queue, client, run, release } = await heldTurn(backend);
            // Populate the reader cache with the prompt row.
            writeSteps([userInput('run the tests'), modelStep()]);
            // Another historical row is appended, then the file becomes unreadable before steer dispatch.
            writeSteps([userInput('also lint'), modelStep()]);
            const transcriptPath = join(logsDir, 'transcript.jsonl');
            chmodSync(transcriptPath, 0o000);
            try {
                queue.push('also lint', REVIEW, 'steer-1');
                expect(await steer(client, 'steer-1')).toEqual({ steered: true });

                // Reads recover without agy having taken steer-1 yet.
                chmodSync(transcriptPath, 0o600);
                await new Promise((resolve) => setTimeout(resolve, 1_600));
                expect(consumedSteer(client, 'steer-1')).toBe(0);

                await endTurn(backend, client, queue, run, release);
                expect(consumedSteer(client, 'steer-1')).toBe(1);
            } finally {
                chmodSync(transcriptPath, 0o600);
            }
        }
    );

    it('keeps an indeterminate dispatch in ownership checks so a competing identical steer cannot steal its row', async () => {
        const indeterminate = () => {
            const error = new Error('ACP dispatch timed out');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            return error;
        };
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests'), modelStep()]);

        queue.push('also lint', REVIEW, 'steer-1');
        queue.push('also lint', REVIEW, 'steer-2');
        backend.steerDispatchError = indeterminate();
        expect(await steer(client, 'steer-1')).toEqual({
            steered: false,
            error: 'Steer outcome is being reconciled'
        });
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);

        backend.steerDispatchError = null;
        expect(await steer(client, 'steer-2')).toEqual({ steered: true });

        // agy recorded only one row before the turn stopped: neither steer may claim it.
        writeSteps([userInput('also lint')]);
        await new Promise((resolve) => setTimeout(resolve, 1_400));
        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);

        backend.steerCompletions[1]!.resolve('cancelled');
        release();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        expect(consumedSteer(client, 'steer-1')).toBe(0);
        expect(consumedSteer(client, 'steer-2')).toBe(0);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-2']);
        queue.close();
        await run;
    });

    it('settles an indeterminate dispatch when transcript evidence uniquely identifies it', async () => {
        const indeterminate = () => {
            const error = new Error('ACP dispatch timed out');
            Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
            return error;
        };
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        writeSteps([userInput('run the tests'), modelStep()]);

        queue.push('also lint', REVIEW, 'steer-1');
        backend.steerDispatchError = indeterminate();
        expect(await steer(client, 'steer-1')).toEqual({
            steered: false,
            error: 'Steer outcome is being reconciled'
        });
        expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-1']);

        writeSteps([userInput('also lint')]);
        release();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        expect(consumedSteer(client, 'steer-1')).toBe(1);
        queue.close();
        await run;
    });

    it('reconciles a prior turn truncated steer row once its full content arrives during a repeat-prompt turn', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        const longSteer = `please check ${'detail '.repeat(80)}end`;
        for (let i = 0; i < 2; i += 1) {
            backend.promptScripts.push(async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: `t${i}`, name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            });
        }
        queue.push('run the tests', REVIEW, 'first');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        // Turn 1: prompt plus a long steer whose compact row is truncated before Turn 1 ends.
        writeSteps([userInput('run the tests'), modelStep()]);
        queue.push(longSteer, REVIEW, 'steer-turn-1');
        expect(await steer(client, 'steer-turn-1')).toEqual({ steered: true });
        const priorSteerStep = nextStep++;
        writeSteps([{
            step_index: priorSteerStep,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            content: '<USER_REQUEST>\nplease check ... [truncated]\n</USER_REQUEST>',
            truncated_fields: ['content']
        }]);

        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
            releases[0]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-turn-1')).toBe(0);

        // Turn 2 repeats Turn 1's steer as its prompt while priorSteerStep is still truncated.
        queue.push(longSteer, REVIEW, 'second');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        writeSteps([userInput(longSteer), modelStep()]);
        queue.push('also lint', REVIEW, 'steer-turn-2');
        expect(await steer(client, 'steer-turn-2')).toEqual({ steered: true });
        writeSteps([userInput('also lint')]);

        // Poll 1 runs while priorSteerStep is still truncated: Turn 2's prompt must stay
        // unconsumed so it can establish the prompt boundary once the prior full row arrives.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect(consumedSteer(client, 'steer-turn-2')).toBe(0);

        // Prior turn's full row now arrives after Turn 2's prompt was sent.
        writeFullSteps([{ step_index: priorSteerStep, ...userInput(longSteer) }]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-turn-2')).toBe(1), { timeout: 3_000 });

        backend.steerCompletions[1]!.resolve('end_turn');
        releases[1]!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
        ).toHaveLength(2));
        queue.close();
        await run;
    });

    it('tracks an echoed image-only steer until its delayed empty row flushes so Turn 2 does not confirm an unrecorded steer', async () => {
        const { session, queue, client } = makeSession();
        registerUploadHandlers(client.rpcHandlerManager as never);
        const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        try {
            const uploadHandler = client.rpcHandlerManager.handlers.get(RPC_METHODS.UploadFile)!;
            const uploaded1 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'echoed-steer.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            const uploaded2 = await uploadHandler({
                sessionId: client.sessionId,
                filename: 'turn2-img-prompt.png',
                content: pngBytes.toString('base64'),
                mimeType: 'image/png'
            }) as { success: boolean; path: string };
            expect(uploaded1.success).toBe(true);
            expect(uploaded2.success).toBe(true);

            const backend = new FakeAgyBackend();
            backend.supportsImages = true;
            const releases: Array<() => void> = [];
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                }
            );

            // Turn 1: prompt row written; image-only steer echoes BEFORE its transcript row flushes,
            // and a text steer is also taken without flushing before Turn 1 ends.
            queue.push('first prompt', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            writeSteps([userInput('first prompt'), modelStep()]);

            queue.push(`@${uploaded1.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded1.path, mimeType: 'image/png', filename: 'echoed-steer.png' }]
            }, 'steer-img-1');
            queue.push('also lint', REVIEW, 'steer-text-1');
            expect(await steer(client, 'steer-img-1')).toEqual({ steered: true });
            expect(await steer(client, 'steer-text-1')).toEqual({ steered: true });

            backend.echo!(formatAcpImageEchoToken('image/png', pngBytes.toString('base64')));
            expect(consumedSteer(client, 'steer-img-1')).toBe(1);

            releases[0]!();
            backend.steerCompletions[0]!.resolve('end_turn');
            backend.steerCompletions[1]!.resolve('end_turn');
            await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

            // Turn 2: image-only prompt and an identical text steer 'also lint'.
            queue.push(`@${uploaded2.path}`, {
                ...REVIEW,
                imageAttachments: [{ path: uploaded2.path, mimeType: 'image/png', filename: 'turn2-img-prompt.png' }]
            }, 'turn-2-img');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            queue.push('also lint', REVIEW, 'steer-text-2');
            expect(await steer(client, 'steer-text-2')).toEqual({ steered: true });

            // Turn 1's delayed empty row + text steer row flush ahead of Turn 2's image-only prompt.
            writeSteps([userInput(''), userInput('also lint')]);
            await new Promise((resolve) => setTimeout(resolve, 1_500));
            expect(consumedSteer(client, 'steer-text-2')).toBe(0);

            // Stop before agy records Turn 2's steer: it must stay indeterminate, not delivered.
            backend.onCancel = () => {
                backend.steerCompletions[2]!.resolve('cancelled');
                releases[1]!();
            };
            await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(
                sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
            ).toHaveLength(2));
            expect(consumedSteer(client, 'steer-text-2')).toBe(0);
            expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-text-2']);
            queue.close();
            await run;
        } finally {
            await cleanupUploadDir(client.sessionId);
        }
    });

    it('confirms a recorded steer after Stop dropped a steer whose text is repeated as subsequent prompts', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        for (let i = 0; i < 3; i += 1) {
            backend.promptScripts.push(async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: `t${i}`, name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            });
        }

        // Turn 1: Stop drops steer 'retry me' before agy ever records it.
        queue.push('initial task', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        writeSteps([userInput('initial task'), modelStep()]);
        queue.push('retry me', REVIEW, 'steer-dropped');
        expect(await steer(client, 'steer-dropped')).toEqual({ steered: true });
        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
            releases[0]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        expect(consumedSteer(client, 'steer-dropped')).toBe(0);

        // Turn 2: user repeats 'retry me' as the prompt with no steer and finishes cleanly.
        queue.push('retry me', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        writeSteps([userInput('retry me'), modelStep()]);
        releases[1]!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
        ).toHaveLength(2));

        // Turn 3: user repeats 'retry me' again and sends a recorded steer 'also lint'.
        queue.push('retry me', REVIEW, 'turn-3');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(3));
        writeSteps([userInput('retry me'), modelStep()]);
        queue.push('also lint', REVIEW, 'steer-turn-3');
        expect(await steer(client, 'steer-turn-3')).toEqual({ steered: true });
        writeSteps([userInput('also lint')]);

        // Ambiguous prompt row resolves once Turn 3's recorded steer arrives, confirming it during the turn.
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-turn-3')).toBe(1), { timeout: 3_000 });

        backend.steerCompletions[1]!.resolve('end_turn');
        releases[2]!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
        ).toHaveLength(3));
        queue.close();
        await run;
    });

    it('skips malformed USER_INPUT rows with null or non-string content during turn cleanup without crashing', async () => {
        const backend = new FakeAgyBackend();
        const { queue, client, run, release } = await heldTurn(backend);
        // Write malformed USER_EXPLICIT USER_INPUT rows (null and object content) on a turn with no steers.
        writeSteps([
            { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: null as unknown as string },
            { source: 'USER_EXPLICIT', type: 'USER_INPUT', content: { unexpected: true } as unknown as string },
            userInput('run the tests'),
            modelStep()
        ]);

        release();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));
        queue.close();
        await run;
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'does not spend unseen entries from an unreadable turn on historical matching rows after read recovery',
        async () => {
            // Historical conversation already contains matching `alpha` and `beta` user rows.
            writeSteps([userInput('alpha'), userInput('beta'), modelStep()]);
            const transcriptPath = join(logsDir, 'transcript.jsonl');
            chmodSync(logsDir, 0o000);
            try {
                const { session, queue, client } = makeSession();
                const backend = new FakeAgyBackend();
                const releases: Array<() => void> = [];
                backend.promptScripts.push(
                    async (onUpdate) => {
                        onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                        await new Promise<void>((resolve) => { releases.push(resolve); });
                    },
                    async (onUpdate) => {
                        onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                        await new Promise<void>((resolve) => { releases.push(resolve); });
                    }
                );

                // Turn 1 starts while transcript is unreadable, takes steers `alpha` and `beta`,
                // and finishes before agy flushes their rows.
                queue.push('turn 1 prompt', REVIEW, 'turn-1');
                const { run } = launch(session, [backend], { brainDir });
                await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

                queue.push('alpha', REVIEW, 'steer-t1-alpha');
                queue.push('beta', REVIEW, 'steer-t1-beta');
                expect(await steer(client, 'steer-t1-alpha')).toEqual({ steered: true });
                expect(await steer(client, 'steer-t1-beta')).toEqual({ steered: true });

                releases[0]!();
                backend.steerCompletions[0]!.resolve('end_turn');
                backend.steerCompletions[1]!.resolve('end_turn');
                await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

                // Transcript becomes readable again before Turn 2 starts.
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);

                // Turn 2 sends prompt `alpha` and dispatches steer `beta` before Turn 1's delayed rows flush.
                queue.push('alpha', REVIEW, 'turn-2');
                await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
                queue.push('beta', REVIEW, 'steer-t2-beta');
                expect(await steer(client, 'steer-t2-beta')).toEqual({ steered: true });

                // Turn 1's delayed `alpha` and `beta` rows flush ahead of Turn 2's rows.
                writeSteps([userInput('alpha'), userInput('beta')]);
                await new Promise((resolve) => setTimeout(resolve, 1_500));
                expect(consumedSteer(client, 'steer-t2-beta')).toBe(0);

                // Stop drops Turn 2's steer before agy records it: must stay indeterminate.
                backend.onCancel = () => {
                    backend.steerCompletions[2]!.resolve('cancelled');
                    releases[1]!();
                };
                await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
                await vi.waitFor(() => expect(
                    sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
                ).toHaveLength(2));
                expect(consumedSteer(client, 'steer-t2-beta')).toBe(0);
                expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-t2-beta']);
                queue.close();
                await run;
            } finally {
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);
            }
        }
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
        'keeps unknown-boundary entries competing during pre-turn scans so a combined row cannot spend separate bounded steers',
        async () => {
            writeSteps([modelStep()]);
            const transcriptPath = join(logsDir, 'transcript.jsonl');
            chmodSync(logsDir, 0o000);
            try {
                const { session, queue, client } = makeSession();
                const backend = new FakeAgyBackend();
                const releases: Array<() => void> = [];
                backend.promptScripts.push(
                    async (onUpdate) => {
                        onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                        await new Promise<void>((resolve) => { releases.push(resolve); });
                    },
                    async (onUpdate) => {
                        onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                        await new Promise<void>((resolve) => { releases.push(resolve); });
                    }
                );

                // Turn 1 starts while unreadable and sends `alpha\n\nbeta` as an unknown-boundary input.
                queue.push('alpha\n\nbeta', REVIEW, 'turn-1');
                const { run } = launch(session, [backend], { brainDir });
                await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

                // Transcript recovers mid-turn, then separate bounded `alpha` and `beta` steers are dispatched.
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);
                queue.push('alpha', REVIEW, 'steer-t1-alpha');
                queue.push('beta', REVIEW, 'steer-t1-beta');
                expect(await steer(client, 'steer-t1-alpha')).toEqual({ steered: true });
                expect(await steer(client, 'steer-t1-beta')).toEqual({ steered: true });

                releases[0]!();
                backend.steerCompletions[0]!.resolve('end_turn');
                backend.steerCompletions[1]!.resolve('end_turn');
                await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

                // The combined `alpha\n\nbeta` row lands between turns before Turn 2 starts.
                // Pre-turn reconciliation must treat the unknown-boundary `alpha\n\nbeta` entry as
                // a competing explanation and MUST NOT spend the bounded `alpha` and `beta` entries.
                writeSteps([userInput('alpha\n\nbeta'), modelStep()]);

                // Turn 2 starts with prompt `alpha` and dispatches steer `beta` before Turn 1's individual rows flush.
                queue.push('alpha', REVIEW, 'turn-2');
                await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
                queue.push('beta', REVIEW, 'steer-t2-beta');
                expect(await steer(client, 'steer-t2-beta')).toEqual({ steered: true });

                // Turn 1's delayed individual `alpha` and `beta` rows flush during Turn 2.
                writeSteps([userInput('alpha'), userInput('beta')]);
                await new Promise((resolve) => setTimeout(resolve, 1_500));
                expect(consumedSteer(client, 'steer-t2-beta')).toBe(0);

                // Stop drops Turn 2's steer: must remain indeterminate, not falsely confirmed.
                backend.onCancel = () => {
                    backend.steerCompletions[2]!.resolve('cancelled');
                    releases[1]!();
                };
                await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
                await vi.waitFor(() => expect(
                    sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
                ).toHaveLength(2));
                expect(consumedSteer(client, 'steer-t2-beta')).toBe(0);
                expect(client.emitSteerIndeterminate).toHaveBeenCalledWith(['steer-t2-beta']);
                queue.close();
                await run;
            } finally {
                chmodSync(logsDir, 0o700);
                chmodSync(transcriptPath, 0o600);
            }
        }
    );

    it('accounts for an already-observed row of two identical steers at turn cleanup so the next turn confirms when the second old row flushes', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        const releases: Array<() => void> = [];
        backend.promptScripts.push(
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            },
            async (onUpdate) => {
                onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                await new Promise<void>((resolve) => { releases.push(resolve); });
            }
        );

        // Turn 1: prompt observed, two identical steers sent, only one row observed before Stop.
        queue.push('turn 1 prompt', REVIEW, 'turn-1');
        const { run } = launch(session, [backend], { brainDir });
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
        writeSteps([userInput('turn 1 prompt'), modelStep()]);

        queue.push('same text', REVIEW, 'steer-t1-a');
        queue.push('same text', REVIEW, 'steer-t1-b');
        expect(await steer(client, 'steer-t1-a')).toEqual({ steered: true });
        expect(await steer(client, 'steer-t1-b')).toEqual({ steered: true });
        writeSteps([userInput('same text')]);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(consumedSteer(client, 'steer-t1-a')).toBe(0);
        expect(consumedSteer(client, 'steer-t1-b')).toBe(0);

        backend.onCancel = () => {
            backend.steerCompletions[0]!.resolve('cancelled');
            backend.steerCompletions[1]!.resolve('cancelled');
            releases[0]!();
        };
        await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }));

        // Turn 2: same-text prompt and same-text steer; Turn 1's second row flushes,
        // followed by Turn 2's own prompt and steer rows.
        queue.push('same text', REVIEW, 'turn-2');
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
        queue.push('same text', REVIEW, 'steer-t2');
        expect(await steer(client, 'steer-t2')).toEqual({ steered: true });

        writeSteps([userInput('same text'), userInput('same text'), userInput('same text')]);
        await vi.waitFor(() => expect(consumedSteer(client, 'steer-t2')).toBe(1), { timeout: 3_000 });

        backend.steerCompletions[2]!.resolve('end_turn');
        releases[1]!();
        await vi.waitFor(() => expect(
            sessionEvents(client).filter((e) => (e as { type?: string }).type === 'ready')
        ).toHaveLength(2));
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
        mcpBridgeHarness.calls.length = 0;
        mcpBridgeHarness.stop.mockClear();
        // Peer guidance in the prompt follows the runner's opt-out.
        vi.stubEnv('HAPI_DISABLE_PEER_TOOLS', '');
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it('wires buildHapiMcpBridge with agy skillLookup, passes mcpServers across new/resume/relaunch, protects manual titles, and stops bridge on cleanup', async () => {
        const { session, queue, client } = makeSession();
        const backend1 = new FakeAgyBackend();
        backend1.supportsSystemPromptAppend = true;
        backend1.agentVersion = '1.5.27';
        backend1.promptScripts.push(async () => {
            backend1.alive = false;
            throw new Error('acp crashed');
        });
        const backend2 = new FakeAgyBackend();
        backend2.supportsSystemPromptAppend = true;
        backend2.agentVersion = '1.5.30';

        const { run } = launch(session, [backend1, backend2]);
        await vi.waitFor(() => expect(backend1.newSessionConfigs).toHaveLength(1));

        expect(mcpBridgeHarness.calls).toHaveLength(1);
        expect(mcpBridgeHarness.calls[0]?.options).toMatchObject({
            workingDirectory: '/tmp/agy-project',
            skillLookup: { workingDirectory: '/tmp/agy-project', flavor: 'agy' },
            enabledTools: ['change_title', 'session_job', 'skill_lookup', 'list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer', 'archive_peer']
        });

        const expectedMcpServers = [{
            name: 'hapi',
            command: 'hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:0/mcp'],
            env: []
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

        // Relaunch reuses the same bridge and forwards mcpServers + meta on resumeSession.
        queue.push('after crash', REVIEW, 'msg-2');
        await vi.waitFor(() => expect(backend2.resumeSessionConfigs).toHaveLength(1));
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
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(1);
    });

    it('replaces the bridge with self-session tools when a relaunched agy acp is older', async () => {
        const { session, queue } = makeSession();
        const backend1 = new FakeAgyBackend();
        backend1.supportsSystemPromptAppend = true;
        backend1.agentVersion = '1.5.27';
        backend1.promptScripts.push(async () => {
            backend1.alive = false;
            throw new Error('acp crashed');
        });
        const backend2 = new FakeAgyBackend();
        backend2.supportsSystemPromptAppend = true;
        backend2.agentVersion = '1.5.2';

        const { run } = launch(session, [backend1, backend2]);
        queue.push('crash turn', REVIEW, 'msg-1');
        await vi.waitFor(() => expect(backend1.alive).toBe(false));
        queue.push('after crash', REVIEW, 'msg-2');
        await vi.waitFor(() => expect(backend2.resumeSessionConfigs).toHaveLength(1));

        expect(mcpBridgeHarness.calls.map((call) => (call.options as { enabledTools: string[] }).enabledTools)).toEqual([
            ['change_title', 'session_job', 'skill_lookup', 'list_peers', 'ping_peer', 'inspect_peer', 'spawn_peer', 'archive_peer'],
            ['change_title', 'session_job', 'skill_lookup']
        ]);
        // The peer-enabled bridge is gone before the older runtime starts.
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(1);
        const meta = backend2.resumeSessionConfigs[0]?.meta as { antigravity?: { systemPrompt?: { append?: string } } };
        expect(meta?.antigravity?.systemPrompt?.append).toContain('Peer session MCP tools are not exposed');
        expect(meta?.antigravity?.systemPrompt?.append).not.toContain('read it with inspect_peer');

        queue.close();
        await run;
        expect(mcpBridgeHarness.stop).toHaveBeenCalledTimes(2);
    });

    it.each([['1.5.26'], ['1.5.27-beta.1'], [null]])('keeps peer tools off agy acp %s, which is not verified to ask before MCP calls', async (version) => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.supportsSystemPromptAppend = true;
        backend.agentVersion = version;
        queue.close();
        await launch(session, [backend]).run;

        expect(mcpBridgeHarness.calls[0]?.options).toMatchObject({
            enabledTools: ['change_title', 'session_job', 'skill_lookup']
        });
        const meta = backend.newSessionConfigs[0]?.meta as { antigravity?: { systemPrompt?: { append?: string } } };
        expect(meta?.antigravity?.systemPrompt?.append).toContain('Peer session MCP tools are not exposed');
        expect(meta?.antigravity?.systemPrompt?.append).not.toContain('read it with inspect_peer');
    });

    it('sends a denied peer call back to agy as a rejection', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.agentVersion = '1.5.27';
        let finish!: () => void;
        backend.promptScripts.push(async () => {
            backend.permissionHandler!({
                id: 'p-peer',
                sessionId: 'agy-conv-new',
                toolCallId: 'call_peer',
                title: 'MCP hapi:ping_peer',
                kind: 'other',
                rawInput: { ServerName: 'hapi', ToolName: 'ping_peer', Arguments: { sessionId: 'abc', message: 'hi' } },
                options: [
                    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Deny', kind: 'reject_once' }
                ]
            });
            await new Promise<void>((resolve) => { finish = resolve; });
        });
        queue.push('message a peer', REVIEW, 'a');
        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(Object.keys(agentState(client).requests ?? {})).toContain('p-peer'));

        const handlers = client.rpcHandlerManager.handlers as Map<string, (payload?: unknown) => Promise<unknown>>;
        await handlers.get(RPC_METHODS.Permission)!({ id: 'p-peer', approved: false, decision: 'denied' });
        await vi.waitFor(() => expect(backend.permissionResponses).toContainEqual({ outcome: 'selected', optionId: 'deny' }));
        expect(backend.permissionResponses).not.toContainEqual({ outcome: 'selected', optionId: 'allow' });

        finish();
        queue.close();
        await run;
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

    it('classifies agy question requests and excludes run_command by kind or command line', () => {
        const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' as const }];
        // A genuine question request: agy titles its question tool "Run ask_question".
        expect(isAgyQuestionRequest({
            id: 'q1', sessionId: 'agy-conv-new', toolCallId: 'call_q1',
            title: 'Run ask_question', kind: 'other', rawInput: {}, options
        })).toBe(true);
        expect(isAgyQuestionRequest({
            id: 'q2', sessionId: 'agy-conv-new', toolCallId: 'call_q2',
            title: 'Ask the user', kind: 'other',
            rawInput: { questions: [{ question: 'Proceed?', options: [] }] }, options
        })).toBe(true);
        // run_command must not read as a question, by kind or by command line.
        expect(isAgyQuestionRequest({
            id: 'cmd1', sessionId: 'agy-conv-new', toolCallId: 'call_cmd1',
            title: 'grep -rn "ask_question" src', kind: 'execute',
            rawInput: { CommandLine: 'grep -rn "ask_question" src' }, options
        })).toBe(false);
        // ACP kind is optional on permission requests; rawInput.CommandLine still identifies run_command.
        expect(isAgyQuestionRequest({
            id: 'cmd2', sessionId: 'agy-conv-new', toolCallId: 'call_cmd2',
            title: 'grep -rn "ask_question" src',
            rawInput: { CommandLine: 'grep -rn "ask_question" src' }, options
        })).toBe(false);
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
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('3', 'hapi', 'list_peers'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('4', 'hapi', 'session_job'), 'request-review')).toBe('approved');
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('5', 'hapi', 'ping_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('6', 'hapi', 'inspect_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('7', 'hapi', 'spawn_peer'), 'request-review')).toBeNull();
        expect(resolveAgyHapiMcpAutoApproval(mkMcpReq('8', 'hapi', 'archive_peer'), 'request-review')).toBeNull();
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

describe('AgyAcpRemoteLauncher Auto reset timing', () => {
    it('resets Auto to default while late-output drain is still pending', async () => {
        const { session, queue } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        backend.postResponseDrainMs = 2000;
        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.draining).toBe(true));

        // Reset must be sent while drain is still pending.
        expect(backend.setModeCalls).toEqual(['auto', 'default']);

        queue.close();
        await run;
    });

    it('does not reset Auto while a steer request is still open, then resets when the steer is answered', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        backend.postResponseDrainMs = 2000;

        let releaseFirst!: () => void;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
            await new Promise<void>((resolve) => { releaseFirst = resolve; });
            onUpdate({ type: 'usage', inputTokens: 1, outputTokens: 1, totalTokens: 2 });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        queue.push('run', { permissionMode: 'auto' }, 'first');

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));

        queue.push('also lint', { permissionMode: 'auto' }, 'steer-1');
        const handlers = client.rpcHandlerManager.handlers as Map<string, (p?: unknown) => Promise<unknown>>;
        const steerResult = await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-1' });
        expect(steerResult).toEqual({ steered: true });

        releaseFirst();
        await vi.waitFor(() => expect(backend.draining).toBe(true));
        // Main answered, but the steer request is still open.
        expect(backend.setModeCalls).toEqual(['auto']);

        const steer = backend.steerCompletions[0]!;
        steer.answer('answered');
        steer.resolve('end_turn');

        // Steer answered: reset now, while drain is still pending.
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto', 'default']));
        expect(backend.draining).toBe(true);

        queue.close();
        await run;
    });

    it('refuses a steer after Auto reset has started during late-output drain', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        backend.postResponseDrainMs = 2000;
        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');

        const { run } = launch(session, [backend]);
        await vi.waitFor(() => expect(backend.draining).toBe(true));
        await vi.waitFor(() => expect(backend.setModeCalls).toEqual(['auto', 'default']));

        queue.push('late steer', { permissionMode: 'auto' }, 'steer-late');
        const handlers = client.rpcHandlerManager.handlers as Map<string, (p?: unknown) => Promise<unknown>>;
        const result = await handlers.get(RPC_METHODS.SteerQueuedMessage)!({ localId: 'steer-late' });

        expect(result).toEqual({ steered: false, error: 'No active steerable turn' });
        expect(backend.steerPrompts).toEqual([]);
        expect(queue.size()).toBe(1);

        queue.close();
        await run;
    });

    it('stops agy after a hung Auto enable, which it could still apply later', async () => {
        vi.useFakeTimers();
        try {
            const { session, queue, client } = makeSession();
            const backend = new FakeAgyBackend();
            backend.availableModes = ['default', 'auto'];
            backend.setMode = async (_sessionId: string, modeId: string) => {
                (backend as any).wireEvents.push(`mode:${modeId}`);
                (backend as any).setModeCalls.push(modeId);
                if (modeId === 'auto') {
                    await new Promise<void>(() => {});
                }
            };
            const replacement = new FakeAgyBackend();
            replacement.availableModes = ['default', 'auto'];
            queue.push('auto-turn', { permissionMode: 'auto' }, 'a');

            const { run } = launch(session, [backend, replacement]);
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(0);
            expect(backend.setModeCalls).toEqual(['auto']);
            expect(backend.prompts).toEqual([]);
            expect(backend.disconnected).toBe(false);

            await vi.advanceTimersByTimeAsync(10_000);

            await vi.waitFor(() => {
                expect(sessionEvents(client)).toContainEqual({
                    type: 'error',
                    message: expect.stringContaining('Failed to switch Antigravity mode')
                });
            });
            expect(backend.prompts).toEqual([]);
            await vi.waitFor(() => expect(backend.disconnected).toBe(true));
            expect(backend.setModeCalls).toEqual(['auto']);

            queue.push('plain turn', { permissionMode: 'request-review' }, 'b');
            await vi.waitFor(() => expect(replacement.prompts).toHaveLength(1));
            expect(backend.prompts).toEqual([]);
            expect(replacement.setModeCalls).toEqual(['default']);

            queue.close();
            await run;
        } finally {
            vi.useRealTimers();
        }
    });

    it('stops agy without waiting for late output when it refuses to leave Auto', async () => {
        const { session, queue, client } = makeSession();
        const backend = new FakeAgyBackend();
        backend.availableModes = ['default', 'auto'];
        backend.postResponseDrainMs = 2000;
        backend.promptScripts.push(async (onUpdate) => {
            onUpdate({ type: 'text', text: 'late answer' });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        const origSetMode = backend.setMode.bind(backend);
        backend.setMode = async (sessionId: string, modeId: string, options?: { afterAnswer?: boolean }) => {
            if (modeId === 'default') {
                (backend as any).wireEvents.push(`mode:${modeId}`);
                (backend as any).setModeCalls.push(modeId);
                throw new Error('reset failed');
            }
            return origSetMode(sessionId, modeId, options);
        };

        queue.push('auto-turn', { permissionMode: 'auto' }, 'a');
        const { run } = launch(session, [backend]);

        await vi.waitFor(() => expect(backend.disconnected).toBe(true));
        expect(backend.draining).toBe(true);
        expect(backend.setModeCalls).toEqual(['auto', 'default']);

        const allAgentMessages = (client.sendAgentMessage as any).mock.calls.flatMap((call: unknown[]) => call);
        expect(JSON.stringify(allAgentMessages)).toContain('late answer');

        await vi.waitFor(() => expect(sessionEvents(client)).toContainEqual({ type: 'ready' }), { timeout: 5000 });
        expect(sessionEvents(client)).toContainEqual({
            type: 'message',
            message: 'Antigravity did not leave Auto mode, so HAPI stopped it. Your next message starts it again.'
        });

        queue.close();
        await run;
    });
});

describe('agy conversation history', () => {
    let brainDir: string;
    beforeEach(() => {
        brainDir = mkdtempSync(join(tmpdir(), 'hapi-agy-history-'));
        vi.mocked(probeAgySignIn).mockReset().mockResolvedValue('inconclusive');
    });
    afterEach(() => { rmSync(brainDir, { recursive: true, force: true }); });

    type Row = [stepIndex: number, source: string, type: string, content?: string];
    // A prompt row carries its own text, as agy writes it; other rows default to `step N`.
    const PROMPT = (index: number, text?: string): Row => [index, 'USER_EXPLICIT', 'USER_INPUT', text];
    const REPLY = (index: number): Row => [index, 'MODEL', 'PLANNER_RESPONSE'];

    function writeTranscript(conversationId: string, rows: Row[]): void {
        const dir = join(brainDir, conversationId, '.system_generated', 'logs');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'transcript.jsonl'), rows.map(([step_index, source, type, content]) =>
            JSON.stringify({ step_index, source, type, status: 'DONE', content: content ?? `step ${step_index}` }) + '\n').join(''));
    }

    function startHistorySession(opts: {
        resume?: string;
        resumeError?: Error;
        metadata?: Record<string, unknown>;
        supportsFork?: boolean;
        flushMetadata?: () => Promise<boolean>;
    } = {}) {
        const { session, queue, client } = makeSession(opts.resume ?? null);
        let metadata: Record<string, unknown> = opts.metadata ?? {};
        client.updateMetadata.mockImplementation((update: (current: object) => object) => {
            metadata = update(metadata) as Record<string, unknown>;
        });
        client.getMetadata.mockImplementation(() => metadata as never);
        const backend = new FakeAgyBackend();
        backend.supportsFork = opts.supportsFork ?? true;
        if (opts.resumeError) backend.resumeError = opts.resumeError;
        if (opts.flushMetadata) client.flushMetadata.mockImplementation(opts.flushMetadata);
        const { run } = launch(session, [backend], { brainDir });
        const turn = async (localId: string, conversationId: string, rows: Row[], failure?: Error) => {
            const done = sessionEvents(client).filter((event) => (event as { type?: string }).type === 'ready').length;
            backend.promptScripts.push(async (onUpdate) => {
                writeTranscript(conversationId, rows);
                if (failure) throw failure;
                onUpdate({ type: 'text', text: 'answer' });
                onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
            });
            queue.push(localId, REVIEW, localId);
            await vi.waitFor(() => expect(
                sessionEvents(client).filter((event) => (event as { type?: string }).type === 'ready').length
            ).toBeGreaterThan(done));
        };
        const rpc = (method: string, payload: unknown = {}) => client.rpcHandlerManager.handlers.get(method)!(payload);
        const stop = async () => { queue.close(); await run; };
        const started = () => vi.waitFor(() => expect(client.emitSessionReady).toHaveBeenCalled());
        return { backend, client, metadata: () => metadata, turn, rpc, stop, started };
    }

    /** The metadata state after each individual `updateMetadata` write. */
    function metadataWrites(client: ReturnType<typeof makeClient>, base: object): object[] {
        let current = base;
        return client.updateMetadata.mock.calls.map(([update]) => (current = (update as (m: object) => object)(current)));
    }

    it('forks after the turn before the selected message', async () => {
        const h = startHistorySession();
        await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
        await h.turn('m2', 'agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3, 'm2'), REPLY(4)]);

        expect(h.metadata()).toMatchObject({
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
            conversationHistoryPoints: { m2: true },
            conversationHistoryIndexes: { m2: 2 }
        });
        expect(h.metadata().conversationHistoryPoints).not.toHaveProperty('m1');
        await expect(h.rpc(RPC_METHODS.ForkConversation, { messageLocalId: 'm2' })).resolves.toEqual({ nativeSessionId: 'agy-conv-fork' });
        await expect(h.rpc(RPC_METHODS.ForkConversation)).resolves.toEqual({ nativeSessionId: 'agy-conv-fork' });
        await expect(h.rpc(RPC_METHODS.ForkConversation, { messageLocalId: 'm1' })).rejects.toThrow('No native history point');
        expect(h.backend.forkCalls).toEqual([
            { sessionId: 'agy-conv-new', messageId: 'step-2' },
            { sessionId: 'agy-conv-new' }
        ]);
        // The child runs in its own agy process, so this one lets go of it.
        expect(h.backend.closeCalls).toEqual(['agy-conv-fork', 'agy-conv-fork']);
        await h.stop();
    });

    it('records the first message of a fork child, whose transcript omits the inherited steps', async () => {
        const h = startHistorySession({
            resume: 'child',
            metadata: { conversationHistoryPoints: { m2: true }, conversationHistoryIndexes: { m2: 2 } }
        });
        await h.turn('m3', 'child', [PROMPT(5, 'm3'), REPLY(7)]);
        expect(h.metadata().conversationHistoryIndexes).toEqual({ m2: 2, m3: 4 });
        await h.stop();
    });

    it('records no point for a message agy never wrote to its transcript', async () => {
        const h = startHistorySession();
        await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
        await h.turn('m2', 'agy-conv-new', [PROMPT(0), REPLY(2)], new Error('prompt rejected'));
        expect(h.metadata()).not.toHaveProperty('conversationHistoryPoints');
        await h.stop();
    });

    it('records a message whose turn failed after agy wrote it', async () => {
        const h = startHistorySession();
        await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
        await h.turn('m2', 'agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3, 'm2')], new Error('turn failed'));
        expect(h.metadata().conversationHistoryIndexes).toEqual({ m2: 2 });
        await h.stop();
    });

    describe('when agy cannot resume the conversation and starts a new one', () => {
        function startReplaced(flushMetadata: () => Promise<boolean>) {
            return startHistorySession({
                resume: 'gone',
                resumeError: new Error('not found'),
                flushMetadata,
                metadata: { conversationHistoryPoints: { m2: true }, conversationHistoryIndexes: { m2: 2 } }
            });
        }

        it('stops offering forks, since the new conversation lacks the earlier messages', async () => {
            const h = startReplaced(async () => true);
            await h.started();
            await h.turn('m3', 'agy-conv-new', [PROMPT(0, 'm3'), REPLY(2)]);
            await h.turn('m4', 'agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3, 'm4'), REPLY(4)]);
            expect(h.metadata()).toMatchObject({ agySessionId: 'agy-conv-new', conversationHistoryDiverged: true, capabilities: {} });
            expect(h.metadata().capabilities).not.toHaveProperty('conversationHistory');
            expect(h.metadata().conversationHistoryPoints).toBeUndefined();
            expect(h.metadata().conversationHistoryIndexes).toBeUndefined();
            await h.stop();
        });

        it('reports ready only after the hub has the new conversation id', async () => {
            let stored!: (ok: boolean) => void;
            const h = startReplaced(() => new Promise<boolean>((resolve) => { stored = resolve; }));
            await vi.waitFor(() => expect(h.metadata()).toHaveProperty('agySessionId', 'agy-conv-new'));
            await vi.waitFor(() => expect(stored).toBeTypeOf('function'));
            // The wait must not hold back the first message.
            await h.turn('m3', 'agy-conv-new', [PROMPT(0, 'm3'), REPLY(2)]);
            expect(h.client.emitSessionReady).not.toHaveBeenCalled();
            stored(true);
            await h.started();
            await h.stop();
        });

        it('does not report ready while the hub has not confirmed the new id', async () => {
            const h = startReplaced(async () => false);
            await h.turn('m3', 'agy-conv-new', [PROMPT(0, 'm3'), REPLY(2)]);
            expect(h.client.emitSessionReady).not.toHaveBeenCalled();
            await h.stop();
        });

        it('refuses to fork while the replacement metadata is still unwritten', async () => {
            let stored!: (ok: boolean) => void;
            const h = startReplaced(() => new Promise<boolean>((resolve) => { stored = resolve; }));
            await vi.waitFor(() => expect(h.metadata()).toHaveProperty('agySessionId', 'agy-conv-new'));
            await vi.waitFor(() => expect(stored).toBeTypeOf('function'));
            await expect(h.rpc(RPC_METHODS.ForkConversation)).rejects.toThrow('Conversation history is diverged');
            expect(h.backend.forkCalls).toEqual([]);
            stored(true);
            await h.stop();
        });

        it('publishes the new id, the divergence flag, and the cleared points in one write', async () => {
            const h = startReplaced(async () => true);
            await h.started();
            const idWrite = metadataWrites(h.client, {
                conversationHistoryPoints: { m2: true },
                conversationHistoryIndexes: { m2: 2 }
            }).find((m) => (m as { agySessionId?: string }).agySessionId === 'agy-conv-new');
            expect(idWrite).toMatchObject({ conversationHistoryDiverged: true });
            expect((idWrite as Record<string, unknown>).conversationHistoryPoints).toBeUndefined();
            expect((idWrite as Record<string, unknown>).conversationHistoryIndexes).toBeUndefined();
            await h.stop();
        });
    });

    it('keeps forks off when an earlier launch lost the conversation', async () => {
        const h = startHistorySession({ resume: 'replacement', metadata: { conversationHistoryDiverged: true } });
        await h.started();
        await h.turn('m1', 'replacement', [PROMPT(4, 'm1'), REPLY(5)]);
        expect(h.metadata()).toMatchObject({ conversationHistoryDiverged: true });
        expect(h.metadata().capabilities).not.toHaveProperty('conversationHistory');
        expect(h.metadata()).not.toHaveProperty('conversationHistoryPoints');
        await h.stop();
    });

    it('refuses to fork a conversation an earlier launch already lost', async () => {
        const h = startHistorySession({ resume: 'replacement', metadata: { conversationHistoryDiverged: true } });
        await h.started();
        await expect(h.rpc(RPC_METHODS.ForkConversation)).rejects.toThrow('Conversation history is diverged');
        expect(h.backend.forkCalls).toEqual([]);
        await h.stop();
    });

    it('offers no fork when agy does not advertise it', async () => {
        const h = startHistorySession({
            supportsFork: false,
            metadata: { capabilities: { conversationHistory: { forkCurrent: true } } }
        });
        await h.started();
        await vi.waitFor(() => expect(h.metadata().capabilities).toEqual({}));
        await h.stop();
    });

    it('says how to fork after agy stopped', async () => {
        const h = startHistorySession();
        await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
        h.backend.isTransportAlive = () => false;
        await expect(h.rpc(RPC_METHODS.ForkConversation)).rejects.toThrow('Send a message to start it again, then fork at that message.');
        expect(h.backend.forkCalls).toEqual([]);
        await h.stop();
    });

    it('refuses to fork while a turn runs', async () => {
        const h = startHistorySession();
        await h.started();
        let finish!: () => void;
        h.backend.promptScripts.push(async (onUpdate) => {
            await new Promise<void>((resolve) => { finish = resolve; });
            onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
        });
        const pending = h.turn('m1', 'agy-conv-new', []);
        await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
        await expect(h.rpc(RPC_METHODS.ForkConversation)).rejects.toThrow('Session is busy');
        finish();
        await pending;
        expect(h.backend.forkCalls).toEqual([]);
        await h.stop();
    });

    describe('when the source advances while a latest-turn fork copies', () => {
        function gateFork(h: ReturnType<typeof startHistorySession>, duringCopy: () => void, payload: unknown = {}): {
            pendingFork: Promise<unknown>;
            release: () => void;
        } {
            let release!: () => void;
            const gate = new Promise<void>((resolve) => { release = resolve; });
            const originalFork = h.backend.forkSession.bind(h.backend);
            h.backend.forkSession = async (config: { sessionId: string }, afterMessageId?: string) => {
                duringCopy();
                await gate;
                return originalFork(config, afterMessageId);
            };
            return { pendingFork: h.rpc(RPC_METHODS.ForkConversation, payload), release };
        }

        it('rejects the fork when a turn starts during the copy', async () => {
            const h = startHistorySession();
            await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
            const { pendingFork, release } = gateFork(h, () => {});
            const turnDone = h.turn('m2', 'agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3), REPLY(4)]);
            await vi.waitFor(() => expect(h.backend.prompts).toHaveLength(2));
            release();
            await expect(pendingFork).rejects.toThrow('Session is busy');
            // The copied native session must not be left behind in agy.
            expect(h.backend.closeCalls).toEqual(['agy-conv-fork']);
            await turnDone;
            await h.stop();
        });

        it('rejects the fork when agy writes new steps during the copy', async () => {
            const h = startHistorySession();
            await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
            const { pendingFork, release } = gateFork(h, () => {
                writeTranscript('agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3), REPLY(4)]);
            });
            release();
            await expect(pendingFork).rejects.toThrow('Session is busy');
            expect(h.backend.closeCalls).toEqual(['agy-conv-fork']);
            await h.stop();
        });

        it('still forks before a chosen message when agy writes new steps', async () => {
            const h = startHistorySession();
            await h.turn('m1', 'agy-conv-new', [PROMPT(0, 'm1'), REPLY(2)]);
            await h.turn('m2', 'agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3, 'm2'), REPLY(4)]);
            const { pendingFork, release } = gateFork(h, () => {
                writeTranscript('agy-conv-new', [PROMPT(0), REPLY(2), PROMPT(3), REPLY(4), PROMPT(5), REPLY(6)]);
            }, { messageLocalId: 'm2' });
            release();
            await expect(pendingFork).resolves.toEqual({ nativeSessionId: 'agy-conv-fork' });
            await h.stop();
        });
    });

    describe('fork point for the prompt row the turn owns', () => {
        type Handlers = Map<string, (payload?: unknown) => Promise<unknown>>;
        const steer = (client: ReturnType<typeof makeClient>, localId: string) =>
            (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.SteerQueuedMessage)!({ localId });
        const consumedSteer = (client: ReturnType<typeof makeClient>, localId: string) =>
            client.emitMessagesConsumed.mock.calls.filter(([ids, opts]) =>
                (ids as string[])[0] === localId && (opts as { steered?: boolean } | undefined)?.steered === true).length;
        const readyCount = (client: ReturnType<typeof makeClient>) =>
            sessionEvents(client).filter((e) => (e as { type?: string } | null)?.type === 'ready').length;

        function trackMetadata(client: ReturnType<typeof makeClient>, base: Record<string, unknown> = {}) {
            let metadata = base;
            client.updateMetadata.mockImplementation((update: (current: object) => object) => {
                metadata = update(metadata) as Record<string, unknown>;
            });
            client.getMetadata.mockImplementation(() => metadata as never);
            return () => metadata;
        }

        /** Runs a prompt whose script writes `rows` while agy answers, then ends cleanly. */
        async function answeredTurn(
            backend: FakeAgyBackend,
            client: ReturnType<typeof makeClient>,
            queue: MessageQueue2<AgyMode>,
            conversation: string,
            localId: string,
            text: string,
            rows: Row[],
            priorReadies: number
        ): Promise<void> {
            backend.promptScripts.push(async (onUpdate) => {
                writeTranscript(conversation, rows);
                onUpdate({ type: 'text', text: 'answer' });
                onUpdate({ type: 'turn_complete', stopReason: 'end_turn' });
            });
            queue.push(text, REVIEW, localId);
            await vi.waitFor(() => expect(readyCount(client)).toBeGreaterThan(priorReadies));
        }

        it('does not take the delayed steer row of the previous turn as the next prompt\'s point', async () => {
            const { session, queue, client } = makeSession();
            const metadata = trackMetadata(client);
            const backend = new FakeAgyBackend();
            backend.supportsFork = true;
            const releases: Array<() => void> = [];
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releases.push(resolve); });
                }
            );

            queue.push('first prompt', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            writeTranscript('agy-conv-new', [PROMPT(0, 'first prompt'), REPLY(2)]);

            // Turn 1 takes `alpha` and `beta` and ends before agy flushes their folded row.
            queue.push('alpha', REVIEW, 'steer-alpha');
            queue.push('beta', REVIEW, 'steer-beta');
            expect(await steer(client, 'steer-alpha')).toEqual({ steered: true });
            expect(await steer(client, 'steer-beta')).toEqual({ steered: true });
            releases[0]!();
            backend.steerCompletions[0]!.resolve('end_turn');
            backend.steerCompletions[1]!.resolve('end_turn');
            await vi.waitFor(() => expect(readyCount(client)).toBe(1));

            // Turn 2 dispatches; its folded steer row flushes before turn 2's own row.
            queue.push('alpha\n\nbeta', REVIEW, 'turn-2');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            writeTranscript('agy-conv-new', [
                PROMPT(0, 'first prompt'), REPLY(2), REPLY(4),
                PROMPT(6, 'alpha\n\nbeta'),
                PROMPT(8, 'alpha\n\nbeta'),
                REPLY(10)
            ]);
            releases[1]!();
            await vi.waitFor(() => expect(readyCount(client)).toBe(2));

            expect(metadata().conversationHistoryIndexes).toEqual({ 'turn-2': 7 });
            expect(metadata().conversationHistoryPoints).toEqual({ 'turn-2': true });
            queue.close();
            await run;
        });

        it('keeps the point from the prompt row when a steer joins the turn or the turn is stopped', async () => {
            const { session, queue, client } = makeSession();
            const metadata = trackMetadata(client);
            const backend = new FakeAgyBackend();
            backend.supportsFork = true;
            // An earlier turn so the tested prompt rows sit past step 0.
            writeTranscript('agy-conv-new', [PROMPT(0, 'earlier'), REPLY(2)]);
            let releaseSteered!: () => void;
            let releaseStopped!: () => void;
            let releaseThird!: () => void;
            backend.promptScripts.push(
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't1', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releaseSteered = resolve; });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't2', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releaseStopped = resolve; });
                },
                async (onUpdate) => {
                    onUpdate({ type: 'tool_call', id: 't3', name: 'run_command', input: {}, status: 'in_progress' });
                    await new Promise<void>((resolve) => { releaseThird = resolve; });
                }
            );

            queue.push('steered prompt', REVIEW, 'turn-1');
            const { run } = launch(session, [backend], { brainDir });
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(1));
            writeTranscript('agy-conv-new', [PROMPT(0, 'earlier'), REPLY(2), PROMPT(4, 'steered prompt'), REPLY(6)]);
            queue.push('lint it', REVIEW, 'steer-1');
            expect(await steer(client, 'steer-1')).toEqual({ steered: true });
            writeTranscript('agy-conv-new', [
                PROMPT(0, 'earlier'), REPLY(2), PROMPT(4, 'steered prompt'), REPLY(6), REPLY(7), PROMPT(8, 'lint it'), REPLY(10)
            ]);
            await vi.waitFor(() => expect(consumedSteer(client, 'steer-1')).toBe(1));
            releaseSteered();
            backend.steerCompletions[0]!.resolve('end_turn');
            await vi.waitFor(() => expect(readyCount(client)).toBe(1));
            // The steer's row must not move the point off the prompt's own row.
            expect(metadata().conversationHistoryIndexes).toEqual({ 'turn-1': 3 });

            // A stopped prompt whose row agy wrote still gets its point.
            queue.push('stopped prompt', REVIEW, 'turn-2');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(2));
            writeTranscript('agy-conv-new', [
                PROMPT(0, 'earlier'), REPLY(2), PROMPT(4, 'steered prompt'), REPLY(6), REPLY(7), PROMPT(8, 'lint it'), REPLY(10),
                REPLY(11), PROMPT(12, 'stopped prompt'), REPLY(14)
            ]);
            backend.onCancel = () => {
                releaseStopped();
            };
            await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(readyCount(client)).toBe(2));
            expect(metadata().conversationHistoryIndexes).toEqual({ 'turn-1': 3, 'turn-2': 11 });

            // A stopped prompt whose row never appeared gets no point.
            queue.push('vanished prompt', REVIEW, 'turn-3');
            await vi.waitFor(() => expect(backend.prompts).toHaveLength(3));
            backend.onCancel = () => {
                releaseThird();
            };
            await (client.rpcHandlerManager.handlers as Handlers).get(RPC_METHODS.Abort)!();
            await vi.waitFor(() => expect(readyCount(client)).toBe(3));
            expect(metadata().conversationHistoryIndexes).toEqual({ 'turn-1': 3, 'turn-2': 11 });
            queue.close();
            await run;
        });

        it('gives no point to a prompt whose row flushed after its turn ended', async () => {
            const { session, queue, client } = makeSession();
            const metadata = trackMetadata(client);
            const backend = new FakeAgyBackend();
            backend.supportsFork = true;
            const { run } = launch(session, [backend], { brainDir });
            await answeredTurn(backend, client, queue, 'agy-conv-new', 'm-late', 'later', [REPLY(2)], 0);
            expect(metadata().conversationHistoryIndexes).toBeUndefined();

            // The prompt's own row flushes before the next prompt dispatches.
            writeTranscript('agy-conv-new', [REPLY(2), PROMPT(4, 'later')]);
            await answeredTurn(
                backend, client, queue, 'agy-conv-new', 'm-next', 'next',
                [REPLY(2), PROMPT(4, 'later'), REPLY(6), PROMPT(8, 'next'), REPLY(10)],
                1
            );

            expect(metadata().conversationHistoryIndexes).toEqual({ 'm-next': 7 });
            queue.close();
            await run;
        });
    });
});
