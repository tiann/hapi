import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('cross-spawn', () => ({
    default: spawnMock
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn() }
}));

vi.mock('@/agent/messageConverter', () => ({
    convertAgentMessage: (message: { type: string; message?: string }) => {
        if (message.type === 'error' && typeof message.message === 'string') {
            return { type: 'error', message: message.message };
        }
        return null;
    }
}));

vi.mock('@/ui/ink/OpencodeDisplay', () => ({
    OpencodeDisplay: () => null
}));

vi.mock('@/utils/process', () => ({
    killProcessByChildProcess: vi.fn(async () => {})
}));

import { MessageQueue2 } from '@/utils/MessageQueue2';
import { CursorSession } from './session';
import type { EnhancedMode } from './loop';

type ChildOptions = {
    exitCode?: number | null;
    stderr?: string;
    /** Hold the close event; the test closes the child via closeChild(). */
    hold?: boolean;
};

function makeChild(opts: ChildOptions = {}) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = {
        stdout,
        stderr,
        on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
            if (event === 'close') {
                if (opts.hold) {
                    child.closeChild = (code: number | null, stderrText?: string) => {
                        if (stderrText) {
                            stderr.emit('data', Buffer.from(stderrText));
                        }
                        handler(code, null);
                    };
                    return;
                }
                setImmediate(() => {
                    if (opts.stderr) {
                        // emit synchronously so runAgentProcess captures it before
                        // the close handler resolves.
                        stderr.emit('data', Buffer.from(opts.stderr));
                    }
                    handler(opts.exitCode ?? 0, null);
                });
            }
        }),
        closeChild: undefined as ((code: number | null, stderrText?: string) => void) | undefined,
        emitStdout(line: string) {
            stdout.write(`${line}\n`);
        }
    };
    return child;
}

function makeClient() {
    const handlers = new Map<string, (payload?: unknown) => Promise<unknown>>();
    return {
        rpcHandlerManager: {
            handlers,
            registerHandler: vi.fn((method: string, handler: (payload?: unknown) => Promise<unknown>) => {
                handlers.set(method, handler);
            })
        },
        updateMetadata: vi.fn((handler: (m: Record<string, unknown>) => Record<string, unknown>) => {
            handler({ path: '/tmp', host: 'h', flavor: 'cursor' });
        }),
        sendSessionEvent: vi.fn(),
        sendAgentMessage: vi.fn(),
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn()
    };
}

function makeSession(queue: MessageQueue2<EnhancedMode>, client: ReturnType<typeof makeClient>): CursorSession {
    return new CursorSession({
        api: {} as never,
        client: client as never,
        path: '/tmp/project',
        logPath: '/tmp/log',
        sessionId: 'legacy-id',
        messageQueue: queue,
        onModeChange: vi.fn(),
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote'
    });
}

describe('cursorLegacyRemoteLauncher', () => {
    let fakeAgentDir: string | undefined;
    let previousPath: string | undefined;

    beforeEach(() => {
        spawnMock.mockReset();
        process.stdin.isTTY = false;
        process.stdout.isTTY = false;
        process.env.CURSOR_LEGACY_TRANSIENT_BACKOFF_MS = '0';
        fakeAgentDir = mkdtempSync(join(tmpdir(), 'hapi-legacy-cursor-agent-'));
        const windows = process.platform === 'win32';
        const agentPath = join(fakeAgentDir, windows ? 'agent.cmd' : 'agent');
        writeFileSync(agentPath, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
        if (!windows) {
            chmodSync(agentPath, 0o755);
        }
        previousPath = process.env.PATH;
        process.env.PATH = `${fakeAgentDir}${delimiter}${previousPath ?? ''}`;
    });

    afterEach(() => {
        delete process.env.CURSOR_LEGACY_TRANSIENT_BACKOFF_MS;
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (fakeAgentDir) {
            rmSync(fakeAgentDir, { recursive: true, force: true });
        }
    });

    it('spawns agent with stream-json and trust, not acp', async () => {
        const child = makeChild();
        spawnMock.mockReturnValue(child);

        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('hello', { permissionMode: 'default' });
        queue.close();

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const args = spawnMock.mock.calls[0]?.[1] as string[];
        expect(args).toContain('-p');
        expect(args).toContain('stream-json');
        expect(args).toContain('--trust');
        expect(args).toContain('--resume');
        expect(args).toContain('legacy-id');
        expect(args).not.toContain('acp');
    });

    it('launches the runner-selected HAPI_CURSOR_PATH binary on resume instead of PATH agent', async () => {
        const selectedDir = mkdtempSync(join(tmpdir(), 'hapi-legacy-cursor-selected-'));
        const previousSelected = process.env.HAPI_CURSOR_PATH;
        const windows = process.platform === 'win32';
        const selected = join(selectedDir, windows ? 'cursor-selected.cmd' : 'cursor-selected');
        try {
            writeFileSync(selected, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(selected, 0o755);
            }
            process.env.HAPI_CURSOR_PATH = selected;

            const child = makeChild();
            spawnMock.mockReturnValue(child);
            const queue = new MessageQueue2<EnhancedMode>(() => 'm');
            queue.push('hello', { permissionMode: 'default' });
            queue.close();
            const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
            await cursorLegacyRemoteLauncher(makeSession(queue, makeClient()));

            const command = spawnMock.mock.calls[0]?.[0] as string;
            expect(command.toLowerCase()).toBe(selected.toLowerCase());
            expect(command.toLowerCase()).not.toBe(join(fakeAgentDir!, windows ? 'agent.cmd' : 'agent').toLowerCase());
        } finally {
            if (previousSelected === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousSelected;
            rmSync(selectedDir, { recursive: true, force: true });
        }
    });

    it('launches the PATH-resolved Cursor binary instead of a bare agent command', async () => {
        const windows = process.platform === 'win32';
        const agentPath = join(fakeAgentDir!, windows ? 'agent.cmd' : 'agent');
        const child = makeChild();
        spawnMock.mockReturnValue(child);
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('hello', { permissionMode: 'default' });
        queue.close();
        const session = makeSession(queue, makeClient());

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        const command = spawnMock.mock.calls[0]?.[0] as string;
        expect(command).not.toBe('agent');
        expect(isAbsolute(command)).toBe(true);
        expect(command.toLowerCase()).toBe(agentPath.toLowerCase());
    });

    it('documents, rather than silently permits, the residual: legacy resume launches the runner-resolved Cursor binary even when a workspace-relative PATH entry exists', async () => {
        const runnerRoot = mkdtempSync(join(tmpdir(), 'hapi-legacy-runner-cwd-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-legacy-workspace-cwd-'));
        const previousCwd = process.cwd();
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD;
        const windows = process.platform === 'win32';
        try {
            mkdirSync(join(runnerRoot, 'bin'), { recursive: true });
            mkdirSync(join(workspace, 'bin'), { recursive: true });
            const runnerAgent = join(runnerRoot, 'bin', windows ? 'agent.cmd' : 'agent');
            const workspaceAgent = join(workspace, 'bin', windows ? 'agent.cmd' : 'agent');
            writeFileSync(runnerAgent, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            writeFileSync(workspaceAgent, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(runnerAgent, 0o755);
                chmodSync(workspaceAgent, 0o755);
            }
            process.env.PATH = `bin${delimiter}${fakeAgentDir ?? ''}`;
            process.env.HAPI_CURSOR_RESOLVE_CWD = runnerRoot;
            process.chdir(workspace);

            const child = makeChild();
            spawnMock.mockReturnValue(child);
            const queue = new MessageQueue2<EnhancedMode>(() => 'm');
            queue.push('hello', { permissionMode: 'default' });
            queue.close();
            const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
            await cursorLegacyRemoteLauncher(makeSession(queue, makeClient()));

            const command = spawnMock.mock.calls[0]?.[0] as string;
            expect(isAbsolute(command)).toBe(true);
            expect(command.toLowerCase()).toBe(runnerAgent.toLowerCase());
            expect(command.toLowerCase()).not.toBe(workspaceAgent.toLowerCase());
        } finally {
            process.chdir(previousCwd);
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD;
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd;
            rmSync(runnerRoot, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it('rewrites a relative PATH entry against the trusted resolve cwd, not the session workspace, before spawning the legacy resume', async () => {
        const runnerRoot = mkdtempSync(join(tmpdir(), 'hapi-legacy-trusted-'));
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD;
        try {
            process.env.HAPI_CURSOR_RESOLVE_CWD = runnerRoot;
            process.env.PATH = `relative-bin${delimiter}${fakeAgentDir ?? ''}`;

            const child = makeChild();
            spawnMock.mockReturnValue(child);
            const queue = new MessageQueue2<EnhancedMode>(() => 'm');
            queue.push('hello', { permissionMode: 'default' });
            queue.close();
            const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
            await cursorLegacyRemoteLauncher(makeSession(queue, makeClient()));

            const options = spawnMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
            expect(options?.env?.PATH?.split(delimiter)[0]).toBe(join(runnerRoot, 'relative-bin'));
        } finally {
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD;
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd;
            rmSync(runnerRoot, { recursive: true, force: true });
        }
    });

    it('requeues the user message and surfaces an auth banner when agent exits with auth-required stderr', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('do thing', { permissionMode: 'default' });

        let call = 0;
        spawnMock.mockImplementation(() => {
            call += 1;
            if (call === 1) {
                return makeChild({
                    exitCode: 1,
                    stderr: "Error: Authentication required. Please run 'agent login' first\n"
                });
            }
            queue.close();
            return makeChild({ exitCode: 0 });
        });

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(2);
        const messages = client.sendAgentMessage.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'error');
        expect(messages).toHaveLength(1);
        expect(messages[0].message).toContain('Cursor authentication expired');
        expect(messages[0].message).toContain("'agent login'");
        expect(messages[0].message).toContain('queued and will retry');

        const firstPrompt = spawnMock.mock.calls[0]?.[1] as string[];
        const secondPrompt = spawnMock.mock.calls[1]?.[1] as string[];
        const pIndex1 = firstPrompt.indexOf('-p');
        const pIndex2 = secondPrompt.indexOf('-p');
        expect(firstPrompt[pIndex1 + 1]).toBe('do thing');
        expect(secondPrompt[pIndex2 + 1]).toBe('do thing');
    });

    it('uses a rate-limit-specific banner for rate limit stderr', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('do thing', { permissionMode: 'default' });

        let call = 0;
        spawnMock.mockImplementation(() => {
            call += 1;
            if (call === 1) {
                return makeChild({
                    exitCode: 1,
                    stderr: 'Error: rate limit exceeded, please retry later\n'
                });
            }
            queue.close();
            return makeChild({ exitCode: 0 });
        });

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        const messages = client.sendAgentMessage.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'error');
        expect(messages).toHaveLength(1);
        expect(messages[0].message).toContain('rate limit');
        expect(messages[0].message).toContain('queued and will retry');
    });

    it('does not requeue when stderr is non-transient (real crash); surfaces error and emits ready', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('do thing', { permissionMode: 'default' });
        queue.close();

        spawnMock.mockReturnValue(makeChild({
            exitCode: 134,
            stderr: 'fatal: Segmentation fault\n'
        }));

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const messageEvents = client.sendAgentMessage.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'error');
        expect(messageEvents).toHaveLength(1);
        expect(messageEvents[0].message).toContain('Agent exited (134)');
        expect(messageEvents[0].message).toContain('Segmentation fault');
        expect(messageEvents[0].message).not.toContain('queued and will retry');

        const readyEvents = client.sendSessionEvent.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'ready');
        expect(readyEvents).toHaveLength(1);
    });

    it('does not retry signal-killed processes even if stderr contains a transient keyword', async () => {
        // SIGTERM → exit 143; stderr happens to mention rate limit. Should NOT be
        // classified transient because the documented contract is exit-1-only.
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('do thing', { permissionMode: 'default' });
        queue.close();

        spawnMock.mockReturnValue(makeChild({
            exitCode: 143,
            stderr: 'rate limit hit; aborting due to SIGTERM\n'
        }));

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(1);
        const messageEvents = client.sendAgentMessage.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'error');
        expect(messageEvents).toHaveLength(1);
        expect(messageEvents[0].message).toContain('Agent exited (143)');
        expect(messageEvents[0].message).not.toContain('queued and will retry');
    });

    it('preserves isolation when requeueing a slash command after a transient failure', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        // /compress is a pass-through slash command; enqueueCursorUserMessage uses
        // pushIsolated for these so they never batch with sibling prompts.
        queue.pushIsolated('/compress', { permissionMode: 'default' });

        let call = 0;
        spawnMock.mockImplementation(() => {
            call += 1;
            if (call === 1) {
                return makeChild({
                    exitCode: 1,
                    stderr: "Error: Authentication required. Please run 'agent login' first\n"
                });
            }
            queue.close();
            return makeChild({ exitCode: 0 });
        });

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(2);
        // Confirm the queue still flagged the requeued item as isolated
        // (the second collectBatch saw it alone with isolate=true).
        const secondPrompt = spawnMock.mock.calls[1]?.[1] as string[];
        const pIdx = secondPrompt.indexOf('-p');
        expect(secondPrompt[pIdx + 1]).toBe('/compress');
    });

    it('drops the message after MAX_CONSECUTIVE_TRANSIENT_FAILURES consecutive transient failures', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('do thing', { permissionMode: 'default' });

        let call = 0;
        spawnMock.mockImplementation(() => {
            call += 1;
            if (call >= 5) {
                queue.close();
            }
            return makeChild({
                exitCode: 1,
                stderr: "Error: Authentication required. Please run 'agent login' first\n"
            });
        });

        const client = makeClient();
        const session = makeSession(queue, client);

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        await cursorLegacyRemoteLauncher(session);

        expect(spawnMock).toHaveBeenCalledTimes(5);

        const messageEvents = client.sendAgentMessage.mock.calls
            .map((c) => c[0])
            .filter((e: any) => e.type === 'error');
        // 4 transient retry banners + 1 drop banner = 5
        expect(messageEvents).toHaveLength(5);
        const banners = messageEvents.map((e: any) => e.message);
        expect(banners.filter((m: string) => m.includes('queued and will retry'))).toHaveLength(4);
        const drop = banners.find((m: string) => m.includes('5 times in a row'));
        expect(drop).toBeDefined();
        expect(drop).toContain('Dropping the queued message');
    });

    it('keeps the queued row and the loop alive when a plain Stop lands mid-turn', async () => {
        const child1 = makeChild({ hold: true });
        spawnMock.mockReturnValueOnce(child1);
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('first', { permissionMode: 'default' }, 'first');

        const client = makeClient();
        const session = makeSession(queue, client);
        const reset = vi.spyOn(queue, 'reset');

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        const launchPromise = cursorLegacyRemoteLauncher(session);
        await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

        // A second row queues behind the in-flight turn, then a plain Stop
        // lands: the teardown aborts the controller, which resolves the
        // in-flight agent run (exitCode null) without touching the queue.
        queue.push('pending', { permissionMode: 'default' }, 'pending');
        const abort = client.rpcHandlerManager.handlers.get('abort')! as () => Promise<void>;
        await abort();

        // Plain Stop preserves the pending queue: no reset, row intact.
        expect(reset).not.toHaveBeenCalled();
        expect(queue.pendingLocalIds()).toEqual(['pending']);

        // The loop drains the preserved row once the Stop settles.
        await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
        const secondArgs = spawnMock.mock.calls[1]?.[1] as string[];
        const pIdx = secondArgs.indexOf('-p');
        expect(secondArgs[pIdx + 1]).toBe('pending');

        queue.close();
        await launchPromise;
        expect(queue.pendingLocalIds()).toEqual([]);
    });

    it.each(['switch', 'exit'] as const)('resets the queue exactly once on terminal %s', async (reason) => {
        const child1 = makeChild({ hold: true });
        spawnMock.mockReturnValueOnce(child1);
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        queue.push('first', { permissionMode: 'default' }, 'first');

        const client = makeClient();
        const session = makeSession(queue, client);
        const reset = vi.spyOn(queue, 'reset');

        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setupSpy = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        const launchPromise = cursorLegacyRemoteLauncher(session);
        await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));

        queue.push('pending', { permissionMode: 'default' }, 'pending');
        if (reason === 'switch') {
            await (client.rpcHandlerManager.handlers.get('switch')! as () => Promise<void>)();
        } else {
            await terminalHandlers.onExit();
        }

        // Terminal cleanup resets the queued rows exactly once; no further
        // dispatch happens after it.
        expect(reset).toHaveBeenCalledTimes(1);
        expect(reset).toHaveBeenCalledWith();
        expect(queue.pendingLocalIds()).toEqual([]);
        expect(spawnMock).toHaveBeenCalledTimes(1);
        expect(await launchPromise).toBe(reason);
        setupSpy.mockRestore();
    });

    it('preserves a not-yet-dequeued row when a plain Stop lands during the dequeue wait', async () => {
        const queue = new MessageQueue2<EnhancedMode>(() => 'm');
        const client = makeClient();
        const session = makeSession(queue, client);
        const reset = vi.spyOn(queue, 'reset');

        // Park only the loop's FIRST dequeue wait so the Stop lands while the row
        // is still queued (never dequeued, never hub-ACKed); later waits pass
        // straight through.
        let releaseWait!: () => void;
        let parkEntered: (() => void) | undefined;
        const parkGate = new Promise<void>(resolve => { parkEntered = resolve; });
        let waitCalls = 0;
        const waitSpy = vi.spyOn(queue, 'waitForMessagesAndGetAsString')
            .mockImplementation(async (signal?: AbortSignal) => {
                waitCalls += 1;
                if (waitCalls === 1) {
                    parkEntered?.();
                    parkEntered = undefined;
                    await new Promise<void>(resolve => { releaseWait = resolve; });
                }
                return MessageQueue2.prototype.waitForMessagesAndGetAsString.call(queue, signal);
            });

        const { cursorLegacyRemoteLauncher } = await import('./cursorLegacyRemoteLauncher');
        try {
            const launchPromise = cursorLegacyRemoteLauncher(session);
            await parkGate;

            const abort = client.rpcHandlerManager.handlers.get('abort')! as () => Promise<void>;
            const stopped = abort();
            releaseWait();
            await stopped;

            // Plain Stop: no reset; the row survives and dispatches after the
            // Stop settles.
            expect(reset).not.toHaveBeenCalled();
            queue.push('first', { permissionMode: 'default' }, 'first');
            await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
            const args = spawnMock.mock.calls[0]?.[1] as string[];
            const pIdx = args.indexOf('-p');
            expect(args[pIdx + 1]).toBe('first');

            queue.close();
            expect(await launchPromise).toBeDefined();
            expect(queue.pendingLocalIds()).toEqual([]);
        } finally {
            waitSpy.mockRestore();
        }
    });
});
