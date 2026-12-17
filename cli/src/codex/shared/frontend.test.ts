import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { releaseStdinForChild } from '@/utils/stdinLifecycle';
import type { RuntimeReady } from './runtime';
import type { SharedLaunchOptions } from './launch';

const state = vi.hoisted(() => ({ existing: false, run: vi.fn(), spawn: vi.fn(), kill: vi.fn() }));
const runtime: RuntimeReady['runtime'] = { id: 'runtime', pid: 1, marker: 'start', endpoint: 'unix://private', command: '/resolved/codex',
    args: [], codexHome: '/isolated/codex', hub: 'hub', authHash: 'auth', sessions: { sid: { threadId: 'thread', namespace: 'ns', active: true } } };
vi.mock('node:child_process', () => ({ spawn: state.spawn, execFileSync: vi.fn() }));
vi.mock('@/api/api', () => ({ ApiClient: { create: async () => ({ getSession: async () => ({ id: 'sid', namespace: 'ns', active: state.existing, metadata: { path: '/work' } }) }) } }));
vi.mock('@/persistence', () => ({ readRunnerState: async () => null }));
vi.mock('@/utils/process', () => ({ isProcessAlive: () => true, killProcessByChildProcess: state.kill }));
vi.mock('@/utils/stdinLifecycle', () => ({ releaseStdinForChild: vi.fn() }));
vi.mock('./registry', () => ({ findRuntime: async () => state.existing ? runtime : undefined, runtimeAlive: () => true }));
vi.mock('./runtime', () => ({ runSharedRuntime: state.run }));
vi.mock('../codexAppServerClient', () => ({ CodexAppServerClient: class {
    setServerRequestHandler() {} async connect() {} async initialize() {} async disconnect() {}
    async request() { return { threadId: 'thread' }; }
} }));
import { runSharedCodex, runtimeControl } from './frontend';
import { CodexAppServerClient } from '../codexAppServerClient';
import { createRootArchive } from './archive';
import type { SharedCodexRoot } from './root';

const tty = [Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'), Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')];
beforeEach(() => {
    vi.clearAllMocks(); state.existing = false;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    state.spawn.mockImplementation(() => new EventEmitter());
    state.kill.mockImplementation(async (child: EventEmitter) => { child.emit('exit', 0); return true; });
    state.run.mockImplementation(async (_options: SharedLaunchOptions, ready?: (ready: RuntimeReady) => void, signal?: AbortSignal) => {
        ready?.({ sessionId: 'sid', runtime });
        await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
    });
});
afterEach(() => {
    for (const [index, stream] of [process.stdin, process.stdout].entries()) {
        if (tty[index]) Object.defineProperty(stream, 'isTTY', tty[index]!);
        else Reflect.deleteProperty(stream, 'isTTY');
    }
});
describe('shared frontend execution ownership', () => {
    it('lets a runner stop finish the archive lookup after the native deadline', async () => {
        vi.useFakeTimers();
        const request = vi.fn(async (method: string) => {
            if (method === 'thread/archive') {
                await new Promise(resolve => setTimeout(resolve, 20_000));
                throw new Error('archive timed out');
            }
            await new Promise(resolve => setTimeout(resolve, 4_900));
            return { data: [{ id: 'thread' }] };
        });
        const root = { threadId: 'thread', client: { request } } as unknown as SharedCodexRoot;
        const { end } = createRootArchive(new Map([['thread', root]]), new WeakSet(), async () => {});
        const control = vi.spyOn(CodexAppServerClient.prototype, 'request').mockImplementation(async (_, __, timeoutMs = 20_000) =>
            Promise.race([
                end(root).then(() => ({ stopped: true })),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error('runner timed out')), timeoutMs))
            ]));
        try {
            const stopped = expect(runtimeControl(runtime, 'hapi/stopSession', 'sid')).resolves.toEqual({ stopped: true });
            await Promise.all([stopped, vi.advanceTimersByTimeAsync(24_900)]);
            expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/archive', 'thread/list']);
        } finally {
            control.mockRestore();
            vi.useRealTimers();
        }
    });

    it.each([0, 1])('stops the owned execution when its primary TUI exits (%s)', async code => {
        const running = runSharedCodex({ workingDirectory: '/work' });
        const result = code ? expect(running).rejects.toThrow('terminal exited') : expect(running).resolves.toBeUndefined();
        await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledOnce());
        const child = state.spawn.mock.results[0].value as EventEmitter; child.emit('exit', code);
        await result;
        expect((state.run.mock.calls[0][2] as AbortSignal).aborted).toBe(true);
        expect(releaseStdinForChild).toHaveBeenCalledBefore(state.spawn);
    });
    it('detaches a secondary TUI without acquiring or ending execution ownership', async () => {
        state.existing = true;
        const running = runSharedCodex({ existingSessionId: 'sid', workingDirectory: '/work' });
        await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledOnce());
        (state.spawn.mock.results[0].value as EventEmitter).emit('exit', 0);
        await running; expect(state.run).not.toHaveBeenCalled(); expect(state.kill).not.toHaveBeenCalled();
        expect(releaseStdinForChild).toHaveBeenCalledBefore(state.spawn);
        expect(state.spawn.mock.calls[0][0]).toBe('/resolved/codex');
    });
    it('uses the ordinary Runner-owned wrapper without spawning a TUI', async () => {
        state.run.mockResolvedValueOnce(undefined);
        await runSharedCodex({ startedBy: 'runner', workingDirectory: '/work' });
        expect(state.run).toHaveBeenCalledOnce(); expect(state.spawn).not.toHaveBeenCalled();
    });
    it('fresh reservedSessionId starts create path (not reopen without thread binding)', async () => {
        // #1911 Critical: prealloc stub stamped as existingSessionId threw
        // "no Codex thread binding". reservedSessionId must fall through to create.
        state.run.mockResolvedValueOnce(undefined);
        await runSharedCodex({
            startedBy: 'runner',
            workingDirectory: '/work',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        });
        expect(state.run).toHaveBeenCalledOnce();
        expect(state.run.mock.calls[0][0]).toMatchObject({
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        });
    });
    it('existingSessionId without thread binding still throws (reopen path)', async () => {
        await expect(runSharedCodex({
            startedBy: 'runner',
            workingDirectory: '/work',
            existingSessionId: 'sid',
        })).rejects.toThrow('no Codex thread binding');
        expect(state.run).not.toHaveBeenCalled();
    });
    it('stops the engine on TUI spawn error and leaves no execution on startup failure', async () => {
        state.run.mockRejectedValueOnce(new Error('startup failed'));
        await expect(runSharedCodex({ workingDirectory: '/work' })).rejects.toThrow('startup failed');
        expect(state.spawn).not.toHaveBeenCalled();
        const running = runSharedCodex({ workingDirectory: '/work' });
        const result = expect(running).rejects.toThrow('TUI unavailable');
        await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledOnce());
        (state.spawn.mock.results[0].value as EventEmitter).emit('error', new Error('TUI unavailable'));
        await result; expect((state.run.mock.calls[1][2] as AbortSignal).aborted).toBe(true);
    });
    it('closes the TUI if its engine ends first', async () => {
        let finish!: () => void;
        state.run.mockImplementationOnce(async (_options: SharedLaunchOptions, ready: (ready: RuntimeReady) => void) => {
            ready({ sessionId: 'sid', runtime }); await new Promise<void>(resolve => { finish = resolve; });
        });
        const running = runSharedCodex({ workingDirectory: '/work' });
        await vi.waitFor(() => expect(state.spawn).toHaveBeenCalledOnce()); finish(); await running;
        expect(state.kill).toHaveBeenCalledOnce();
    });
});
