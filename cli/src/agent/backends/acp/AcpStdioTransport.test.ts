import { afterEach, describe, expect, test, vi } from 'vitest';
import type { ChildProcess } from 'node:child_process';

const guard = vi.hoisted(() => ({
    register: vi.fn(),
    unregister: vi.fn(),
    recordChildPid: vi.fn(),
    getLockDir: vi.fn(() => '/tmp/test-hapi/locks/agent-acp-active'),
    isActive: vi.fn(() => true),
    describeState: vi.fn((childPid?: number | null) => ({
        lockDir: '/tmp/test-hapi/locks/agent-acp-active',
        inProcessCount: 1,
        childPid: childPid ?? null,
        childAlive: false,
        guardActive: true
    }))
}));

const spawnState = vi.hoisted(() => ({
    exitHandlers: [] as Array<(code: number | null, signal: NodeJS.Signals | null) => void>,
    closeHandlers: [] as Array<(code: number | null, signal: NodeJS.Signals | null) => void>,
    stdoutDataHandlers: [] as Array<(chunk: string) => void>,
    stdinErrorHandlers: [] as Array<(error: Error) => void>,
    stdinEnd: vi.fn(),
    stdinWrite: vi.fn<(chunk: string) => boolean>(() => true),
    kill: vi.fn(),
    exitCode: null as number | null,
    pid: 424242 as number | undefined,
    spawnCallOrder: [] as string[]
}));

vi.mock('./agentCliGuard', () => ({
    registerActiveAcpTransport: (...args: unknown[]) => {
        spawnState.spawnCallOrder.push('register');
        return guard.register(...args);
    },
    unregisterActiveAcpTransport: guard.unregister,
    recordActiveAcpChildPid: guard.recordChildPid,
    getAgentAcpLockDir: guard.getLockDir,
    isAgentAcpTransportActive: guard.isActive,
    describeAgentAcpGuardState: guard.describeState
}));

vi.mock('@/utils/process', () => ({
    killProcessByChildProcess: vi.fn(async () => undefined)
}));

const leaseState = vi.hoisted(() => ({
    /** When set, overrides the real (fast, uncontended) lease acquire with a
     * caller-controlled promise, so a test can hold the lease wait open to
     * assert onBeforeSpawn only fires after it resolves. */
    acquireOverride: null as (() => Promise<void>) | null
}));

vi.mock('@hapi/protocol/agentCliSpawnLease', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@hapi/protocol/agentCliSpawnLease')>();
    return {
        ...actual,
        acquireAgentCliSpawnLease: (...args: Parameters<typeof actual.acquireAgentCliSpawnLease>) =>
            leaseState.acquireOverride ? leaseState.acquireOverride() : actual.acquireAgentCliSpawnLease(...args)
    };
});

const spawnMock = vi.hoisted(() => vi.fn(() => {
        spawnState.spawnCallOrder.push('spawn');
        spawnState.exitHandlers = [];
        spawnState.closeHandlers = [];
        spawnState.stdoutDataHandlers = [];
        spawnState.stdinErrorHandlers = [];
        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const proc = {
            get pid() {
                return spawnState.pid;
            },
            get exitCode() {
                return spawnState.exitCode;
            },
            stdout: {
                setEncoding: vi.fn(),
                on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                    if (event === 'data') {
                        spawnState.stdoutDataHandlers.push(handler as (chunk: string) => void);
                    }
                    handlers.set(`stdout:${event}`, [...(handlers.get(`stdout:${event}`) ?? []), handler]);
                })
            },
            stderr: {
                setEncoding: vi.fn(),
                on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                    handlers.set(`stderr:${event}`, [...(handlers.get(`stderr:${event}`) ?? []), handler]);
                })
            },
            stdin: {
                on: vi.fn((event: string, handler: (error: Error) => void) => {
                    if (event === 'error') spawnState.stdinErrorHandlers.push(handler);
                }),
                end: (...args: unknown[]) => spawnState.stdinEnd(...args),
                write: (chunk: string) => spawnState.stdinWrite(chunk)
            },
            on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                if (event === 'exit') {
                    spawnState.exitHandlers.push(handler as (code: number | null, signal: NodeJS.Signals | null) => void);
                }
                if (event === 'close') {
                    spawnState.closeHandlers.push(handler as (code: number | null, signal: NodeJS.Signals | null) => void);
                }
                handlers.set(`proc:${event}`, [...(handlers.get(`proc:${event}`) ?? []), handler]);
            }),
            kill: (...args: unknown[]) => spawnState.kill(...args)
        };
        return proc;
    }));

vi.mock('cross-spawn', () => ({
    default: spawnMock
}));

vi.mock('node:child_process', () => ({
    spawn: vi.fn(() => {
        spawnState.spawnCallOrder.push('spawn');
        spawnState.exitHandlers = [];
        spawnState.closeHandlers = [];
        spawnState.stdoutDataHandlers = [];
        spawnState.stdinErrorHandlers = [];
        const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
        const proc = {
            get pid() {
                return spawnState.pid;
            },
            get exitCode() {
                return spawnState.exitCode;
            },
            stdout: {
                setEncoding: vi.fn(),
                on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                    if (event === 'data') {
                        spawnState.stdoutDataHandlers.push(handler as (chunk: string) => void);
                    }
                    handlers.set(`stdout:${event}`, [...(handlers.get(`stdout:${event}`) ?? []), handler]);
                })
            },
            stderr: {
                setEncoding: vi.fn(),
                on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                    handlers.set(`stderr:${event}`, [...(handlers.get(`stderr:${event}`) ?? []), handler]);
                })
            },
            stdin: {
                get writableEnded() { return spawnState.stdinEnd.mock.calls.length > 0; },
                on: vi.fn((event: string, handler: (error: Error) => void) => {
                    if (event === 'error') spawnState.stdinErrorHandlers.push(handler);
                }),
                end: (...args: unknown[]) => spawnState.stdinEnd(...args),
                write: (chunk: string) => spawnState.stdinWrite(chunk)
            },
            on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
                if (event === 'exit') {
                    spawnState.exitHandlers.push(handler as (code: number | null, signal: NodeJS.Signals | null) => void);
                }
                if (event === 'close') {
                    spawnState.closeHandlers.push(handler as (code: number | null, signal: NodeJS.Signals | null) => void);
                }
                handlers.set(`proc:${event}`, [...(handlers.get(`proc:${event}`) ?? []), handler]);
            }),
            kill: (...args: unknown[]) => spawnState.kill(...args)
        };
        return proc;
    })
}));

import { AcpStdioTransport, isAcpIndeterminateError } from './AcpStdioTransport';
import { killProcessByChildProcess } from '@/utils/process';
import { logger } from '@/ui/logger';

function emitStdout(chunk: string): void {
    for (const handler of spawnState.stdoutDataHandlers) {
        handler(chunk);
    }
}

describe('AcpStdioTransport agent CLI guard', () => {
    afterEach(() => {
        guard.register.mockClear();
        guard.unregister.mockClear();
        guard.recordChildPid.mockClear();
        guard.getLockDir.mockClear();
        guard.isActive.mockClear();
        guard.describeState.mockClear();
        guard.describeState.mockImplementation((childPid?: number | null) => ({
            lockDir: '/tmp/test-hapi/locks/agent-acp-active',
            inProcessCount: 1,
            childPid: childPid ?? null,
            childAlive: false,
            guardActive: true
        }));
        spawnState.stdinWrite.mockReset();
        spawnState.stdinWrite.mockReturnValue(true);
        spawnState.stdinEnd.mockClear();
        spawnState.kill.mockClear();
        vi.mocked(killProcessByChildProcess).mockClear();
        leaseState.acquireOverride = null;
        spawnState.exitCode = null;
        spawnState.pid = 424242;
        spawnState.spawnCallOrder = [];
        spawnState.exitHandlers = [];
        spawnState.closeHandlers = [];
        spawnState.stdoutDataHandlers = [];
    });

    test('registers cross-process guard only for Cursor agent command', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        expect(guard.register).toHaveBeenCalledTimes(1);
        expect(guard.recordChildPid).toHaveBeenCalledWith(424242);
        await transport.close();
        expect(guard.unregister).toHaveBeenCalledTimes(1);
        expect(guard.unregister).toHaveBeenCalledWith({ childPid: 424242 });
    });

    test('registers the ACP guard before spawn so list-models cannot race the new child', async () => {
        spawnState.spawnCallOrder = [];
        await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        expect(spawnState.spawnCallOrder.indexOf('register')).toBeGreaterThanOrEqual(0);
        expect(spawnState.spawnCallOrder.indexOf('spawn')).toBeGreaterThan(
            spawnState.spawnCallOrder.indexOf('register')
        );
    });

    test('keeps the ACP guard held across exit until close drains stdio', async () => {
        await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        guard.unregister.mockClear();

        for (const handler of spawnState.exitHandlers) {
            handler(143, null);
        }
        expect(guard.unregister).not.toHaveBeenCalled();

        for (const handler of spawnState.closeHandlers) {
            handler(143, null);
        }
        expect(guard.unregister).toHaveBeenCalledTimes(1);
        expect(guard.unregister).toHaveBeenCalledWith({ childPid: 424242 });
    });

    test('does not register guard for non-agent ACP backends', async () => {
        for (const command of ['gemini', 'opencode', 'kimi']) {
            guard.register.mockClear();
            guard.unregister.mockClear();
            guard.recordChildPid.mockClear();
            await AcpStdioTransport.create({ command });
            expect(guard.register).not.toHaveBeenCalled();
            expect(guard.recordChildPid).not.toHaveBeenCalled();
            expect(guard.unregister).not.toHaveBeenCalled();
        }
    });

    test('registers the ACP guard for a resolved Windows Cursor batch shim', async () => {
        const transport = await AcpStdioTransport.create({
            command: process.platform === 'win32'
                ? 'C:\\Program Files\\cursor\\agent.bat'
                : '/opt/cursor/agent.bat',
            args: ['acp']
        });
        expect(guard.register).toHaveBeenCalledTimes(1);
        await transport.close();
        expect(guard.unregister).toHaveBeenCalledTimes(1);
    });

    test('registers the ACP guard for Cursor flavor even when the basename is unexpected', async () => {
        const transport = await AcpStdioTransport.create({
            command: '/opt/cursor/cursor-agent-bin',
            args: ['acp'],
            flavor: 'cursor'
        });
        expect(guard.register).toHaveBeenCalledTimes(1);
        await transport.close();
        expect(guard.unregister).toHaveBeenCalledTimes(1);
    });

    test('fires onBeforeSpawn only after a held spawn lease resolves, not before', async () => {
        // Dimension: the caller's identity capture (passed as onBeforeSpawn)
        // must reflect whatever is true AFTER the lease wait, not before it
        // -- a queued launch that starts only once another process releases
        // the lease could otherwise stamp a pre-wait capture onto a process
        // that is actually the post-wait (potentially upgraded) executable.
        // A lease that resolves instantly (the default in every other test
        // here) cannot distinguish "called after the wait" from "called
        // before create() even runs" -- both look identical when there is no
        // wait to hold open. Held via a controllable deferred so the test
        // asserts the call has NOT happened while the lease is still
        // pending, not merely that it eventually happens.
        let releaseLease: (() => void) | undefined;
        const leaseHeld = new Promise<void>((resolve) => {
            releaseLease = resolve;
        });
        leaseState.acquireOverride = () => leaseHeld;

        const onBeforeSpawn = vi.fn();
        const createPromise = AcpStdioTransport.create({
            command: 'agent',
            args: ['acp'],
            onBeforeSpawn
        });

        await Promise.resolve();
        await Promise.resolve();
        expect(onBeforeSpawn).not.toHaveBeenCalled();
        expect(spawnState.spawnCallOrder).not.toContain('spawn');

        releaseLease?.();
        await createPromise;

        expect(onBeforeSpawn).toHaveBeenCalledTimes(1);
        expect(spawnState.spawnCallOrder).toContain('spawn');
    });

    test('fires onBeforeSpawn before spawn on the unguarded (non-Cursor) path too', async () => {
        const onBeforeSpawn = vi.fn(() => {
            expect(spawnState.spawnCallOrder).not.toContain('spawn');
        });
        await AcpStdioTransport.create({ command: 'gemini', args: [], onBeforeSpawn });
        expect(onBeforeSpawn).toHaveBeenCalledTimes(1);
        expect(spawnState.spawnCallOrder).toContain('spawn');
    });

    test('does not register the Cursor ACP guard for Grok resolving to a bare-agent alias', async () => {
        // Grok can resolve to a command whose basename is literally `agent`
        // (a supported alias) or `cursor-agent` -- isCursorAgentCliCommand
        // cannot tell that apart from Cursor's own binary by basename
        // alone. An explicit flavor other than 'cursor' must be
        // authoritative over the basename heuristic, or a Grok session
        // registers as a Cursor ACP transport and blocks a separate Cursor
        // install's own discovery.
        guard.register.mockClear();
        const customSpawn = vi.fn(() => spawnMock() as unknown as ChildProcess);
        await AcpStdioTransport.create({
            command: 'agent',
            args: ['--cwd', '/work', 'agent', 'stdio'],
            flavor: 'grok',
            spawnProcess: customSpawn
        });
        expect(guard.register).not.toHaveBeenCalled();
        // The guarded branch bypasses spawnProcess entirely and calls the
        // module-level spawn directly -- confirms this took the UNguarded
        // branch, which honors the caller's own spawn override.
        expect(customSpawn).toHaveBeenCalledTimes(1);
    });
});

describe('AcpStdioTransport plain-text stdout', () => {
    afterEach(() => {
        spawnState.stdinWrite.mockReset();
        spawnState.stdinWrite.mockReturnValue(true);
        spawnState.stdinEnd.mockClear();
        vi.mocked(killProcessByChildProcess).mockClear();
        spawnState.exitCode = null;
        spawnState.exitHandlers = [];
        spawnState.closeHandlers = [];
        spawnState.stdoutDataHandlers = [];
    });

    test('reports itself dead once the agent process exits', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agy', args: ['acp'] });
        expect(transport.isAlive()).toBe(true);

        for (const handler of spawnState.exitHandlers) handler(null, 'SIGKILL');

        expect(transport.isAlive()).toBe(false);
        await transport.close();
    });

    test('ignores Cursor worktree banner and keeps JSON-RPC session alive', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const notifications: Array<{ method: string; params: unknown }> = [];
        transport.onNotification((method, params) => {
            notifications.push({ method, params });
        });

        const pending = transport.sendRequest('initialize', { protocolVersion: 1 });

        emitStdout('Using worktree: /home/heavygee/.cursor/worktrees/driver/acp\n');
        emitStdout(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { protocolVersion: 1 }
        })}\n`);

        await expect(pending).resolves.toEqual({ protocolVersion: 1 });
        expect(spawnState.stdinEnd).not.toHaveBeenCalled();
        expect(killProcessByChildProcess).not.toHaveBeenCalled();

        emitStdout(`${JSON.stringify({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionUpdate: 'agent_message_chunk' }
        })}\n`);
        expect(notifications).toEqual([{
            method: 'session/update',
            params: { sessionUpdate: 'agent_message_chunk' }
        }]);

        await transport.close();
    });

    test('keeps the JSON-RPC error code on a rejected request', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agy', args: ['acp'] });
        const pending = transport.sendRequest('session/prompt');

        emitStdout(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32603, message: 'the running prompt is waiting for a permission or question answer' }
        })}\n`);

        await expect(pending).rejects.toMatchObject({
            message: 'the running prompt is waiting for a permission or question answer',
            code: -32603
        });
        await transport.close();
    });

    test('ignores non-object JSON lines without killing the session', async () => {
        const transport = await AcpStdioTransport.create({ command: 'gemini' });
        const pending = transport.sendRequest('initialize');

        emitStdout('42\n');
        emitStdout('"hello"\n');
        emitStdout(`${JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { ok: true }
        })}\n`);

        await expect(pending).resolves.toEqual({ ok: true });
        expect(spawnState.stdinEnd).not.toHaveBeenCalled();
        expect(killProcessByChildProcess).not.toHaveBeenCalled();
        await transport.close();
    });

    test('treats unknown non-JSON stdout as a fatal protocol error', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const pending = transport.sendRequest('initialize');

        expect(spawnState.stdoutDataHandlers.length).toBeGreaterThan(0);
        emitStdout('not-a-json-rpc-frame\n');
        expect(spawnState.stdinEnd).toHaveBeenCalled();

        await expect(pending).rejects.toThrow('Failed to parse JSON-RPC from ACP agent');
        expect(killProcessByChildProcess).toHaveBeenCalled();
        await expect(transport.sendRequest('session/new')).rejects.toThrow(
            'Failed to parse JSON-RPC from ACP agent'
        );
    });
});

describe('AcpStdioTransport stdin errors', () => {
    test('rejects pending requests when stdin emits EPIPE', async () => {
        const transport = await AcpStdioTransport.create({ command: 'test-agent' });
        const pending = transport.sendRequest('initialize', {});
        const failure = Object.assign(new Error('broken pipe'), { code: 'EPIPE' });
        expect(spawnState.stdinErrorHandlers).toHaveLength(1);
        spawnState.stdinErrorHandlers[0](failure);
        await expect(pending).rejects.toMatchObject({ code: 'EPIPE' });
        await expect(transport.sendRequest('initialize', {})).rejects.toThrow();
    });
});

describe('AcpStdioTransport closed stdin writes', () => {
    afterEach(() => {
        spawnState.stdinWrite.mockReset();
        spawnState.stdinWrite.mockReturnValue(true);
        spawnState.stdinEnd.mockClear();
        spawnState.exitCode = null;
        spawnState.exitHandlers = [];
        spawnState.closeHandlers = [];
        spawnState.stdoutDataHandlers = [];
    });

    test('rejects new requests after process exit before close without writing stdin', async () => {
        const transport = await AcpStdioTransport.create({ command: 'gemini' });
        spawnState.exitCode = 1;
        spawnState.stdinWrite.mockClear();

        for (const handler of spawnState.exitHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/new')).rejects.toThrow(
            'ACP process exited (code=1, signal=null)'
        );
        expect(spawnState.stdinWrite).not.toHaveBeenCalled();
        expect(() => transport.sendNotification('session/cancel', {})).not.toThrow();
        expect(spawnState.stdinWrite).not.toHaveBeenCalled();

        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }
    });

    test('rejects new requests after the ACP process exits instead of throwing from stdin.write', async () => {
        const transport = await AcpStdioTransport.create({ command: 'gemini' });
        spawnState.exitCode = 1;
        spawnState.stdinWrite.mockImplementation(() => {
            throw new Error('WritableIterable is closed');
        });

        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/new')).rejects.toThrow(
            'ACP process exited (code=1, signal=null)'
        );
        expect(() => transport.sendNotification('session/cancel', {})).not.toThrow();
    });

    test('includes recent stderr on process close so callers can classify model rejection', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);
        expect(stderrHandlers.length).toBeGreaterThan(0);

        for (const handler of stderrHandlers) {
            handler('Cannot use this model: grok-4.5[fast=true]. Available models: auto, composer-2.5\n');
        }

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /ACP process exited \(code=1, signal=null(?:, childPid=\d+, lock=[^)]+)?\)\. stderr: Cannot use this model: grok-4\.5\[fast=true\]/
        );
    });

    test('accumulates split stderr chunks so Cannot use this model survives a catalog follow-up chunk', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        for (const handler of stderrHandlers) {
            handler('Cannot use this model: grok-4.5[fast=true]. Available models: auto, ');
            handler('composer-2.5, cursor-grok-4.5-high-fast\n');
        }

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /Cannot use this model: grok-4\.5\[fast=true\][\s\S]*Available models:[\s\S]*composer-2\.5/
        );
    });

    test('preserves Cannot use this model when the keyword itself is split across chunks', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        const seen: Array<{ type: string; message: string }> = [];
        transport.onStderrError((error) => {
            seen.push({ type: error.type, message: error.message });
        });

        for (const handler of stderrHandlers) {
            handler('Cannot use this mo');
            handler('del: grok-4.5[fast=true]. Available models: auto\n');
        }

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /Cannot use this model: grok-4\.5\[fast=true\]/
        );
        expect(seen.some((entry) => /Cannot use this model: grok-4\.5\[fast=true\]/.test(entry.message))).toBe(true);
    });

    test('waits for the model id before emitting Cannot use this model via onStderrError', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        const seen: string[] = [];
        transport.onStderrError((error) => {
            seen.push(error.message);
        });

        for (const handler of stderrHandlers) {
            handler('Cannot use this model: ');
            expect(seen).toEqual([]);
            handler('stale-id. Available models: auto\n');
        }

        expect(seen).toEqual([
            'Cannot use this model: stale-id. Available models: auto'
        ]);

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }
        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /Cannot use this model: stale-id/
        );
    });

    test('pins Cannot use this model head when Available models catalog exceeds the rolling window', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        const hugeCatalog = Array.from({ length: 2_000 }, (_, i) => `model-${i}`).join(', ');
        for (const handler of stderrHandlers) {
            handler(`Cannot use this model: stale-id. Available models: ${hugeCatalog}\n`);
        }

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /Cannot use this model: stale-id/
        );
    });

    test('keeps the head of long stderr so Cannot use this model survives Available models lists', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        const longCatalog = Array.from({ length: 400 }, (_, i) => `model-${i}`).join(', ');
        for (const handler of stderrHandlers) {
            handler(`Cannot use this model: stale-id. Available models: ${longCatalog}\n`);
        }

        spawnState.exitCode = 1;
        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        await expect(transport.sendRequest('session/load')).rejects.toThrow(
            /Cannot use this model: stale-id/
        );
    });

    test('reports Cannot use this model stderr via onStderrError with Cursor text intact', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent', args: ['acp'] });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => {
            seen.push(error);
        });

        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        for (const handler of stderrHandlers) {
            handler('Cannot use this model: grok-4.5[fast=true]. Available models: auto\n');
        }

        expect(seen).toEqual([{
            type: 'model_not_found',
            message: 'Cannot use this model: grok-4.5[fast=true]. Available models: auto',
            raw: 'Cannot use this model: grok-4.5[fast=true]. Available models: auto'
        }]);
    });

    test.each([
        ['status 401', 'authentication'],
        ['status 404', 'model_not_found'],
        ['Cannot use this model: stale-id', 'model_not_found'],
        ['unexpected error', 'unknown']
    ])('reports newline-free %s stderr immediately', async (chunk, type) => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        for (const handler of handlers) handler(chunk);

        expect(seen.map((error) => error.type)).toEqual([type]);
    });

    test('keeps Chromium framework log lines off onStderrError', async () => {
        // An agent CLI shipped inside an Electron app prints base-logging lines
        // at every start (codesign checks, console messages). Their message
        // part carries words the keyword rules classify — read as errors they
        // landed in DSH conversations, one per child start.
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        const codeSign = '[1205/133553.123456:ERROR:electron/shell/common/mac/codesign_util.cc(87)] ' +
            'SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-67054 "(null)" (-67054)';
        for (const handler of handlers) {
            handler(`${codeSign}\n`);
            // the same line arriving in pieces, without its newline yet
            handler(codeSign.slice(0, 31));
            handler(`${codeSign.slice(31)}\n`);
            handler('[1205/133553.123456:INFO:CONSOLE(12)] "Failed to load resource: the server responded with a status of 404"\n');
            handler('[1205/133553.123456:ERROR:auth.cc(3)] Authentication required\n');
            // a real report from the agent, right after the noise
            handler('Error: url is not supported for stdio\n');
        }

        expect(seen).toEqual([{
            type: 'unknown',
            message: 'Error: url is not supported for stdio',
            raw: 'Error: url is not supported for stdio'
        }]);
    });

    test('does not report a newline-free Chromium log line as an error', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        for (const handler of handlers) {
            handler('[1205/133553.123456:ERROR:electron/shell/common/mac/codesign_util.cc(87)] ' +
                'SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-67054 "(null)" (-67054)');
        }

        expect(seen).toEqual([]);
    });

    test('reports only the real error when noise and reports arrive in one chunk', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        // framework noise, a real report, more noise — including one whose
        // message alone would have read as an authentication failure.
        for (const handler of handlers) {
            handler('[72341:72343:1205/133553.123456:ERROR:electron/shell/common/mac/codesign_util.cc:149] ' +
                'SecCodeCheckValidity: Error Domain=NSOSStatusErrorDomain Code=-67054 "(null)" (-67054)\n' +
                'Error: url is not supported for stdio\n' +
                '[1205/133553.123456:ERROR:network_service.cc:87] permission denied\n');
        }

        expect(seen).toEqual([{
            type: 'unknown',
            message: 'Error: url is not supported for stdio',
            raw: 'Error: url is not supported for stdio'
        }]);
    });

    test('drops a bare Error: line, and does not report it early while its message is still arriving', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        for (const handler of handlers) handler('Error:\n');
        expect(seen).toEqual([]);

        // the same line cut after the word: nothing yet, the full line once
        for (const handler of handlers) handler('Error:');
        expect(seen).toEqual([]);
        for (const handler of handlers) handler(' url is not supported for stdio\n');
        expect(seen).toEqual([{
            type: 'unknown',
            message: 'Error: url is not supported for stdio',
            raw: 'Error: url is not supported for stdio'
        }]);
    });

    test('reports a completed non-HTTP/2 cancellation record', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => seen.push(error));
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        for (const handler of handlers) handler('Error: request canceled by provider\n');

        expect(seen).toEqual([{
            type: 'unknown',
            message: 'Error: request canceled by provider',
            raw: 'Error: request canceled by provider'
        }]);
    });

    test('parses stall signatures split across stderr chunks without waiting for close', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const seen: Array<{ type: string; message: string; raw: string }> = [];
        transport.onStderrError((error) => {
            seen.push(error);
        });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const stderrHandlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (chunk: string) => void);

        for (const handler of stderrHandlers) {
            handler('provider unavailable, retry');
            handler('ing in 30 seconds\n');
            handler('Error: T: [canceled] ht');
            handler('tp/2 stream closed with error code CANCEL (0x8)');
        }

        expect(seen).toEqual([
            {
                type: 'unknown',
                message: 'The ACP agent is retrying after an upstream failure. The turn may be stalled.',
                raw: 'provider unavailable, retrying in 30 seconds'
            },
            {
                type: 'unknown',
                message: 'Upstream request was cancelled. The agent may be retrying or stalled.',
                raw: 'Error: T: [canceled] http/2 stream closed with error code CANCEL (0x8)'
            }
        ]);

        for (const handler of spawnState.closeHandlers) {
            handler(1, null);
        }

        expect(seen).toEqual([
            {
                type: 'unknown',
                message: 'The ACP agent is retrying after an upstream failure. The turn may be stalled.',
                raw: 'provider unavailable, retrying in 30 seconds'
            },
            {
                type: 'unknown',
                message: 'Upstream request was cancelled. The agent may be retrying or stalled.',
                raw: 'Error: T: [canceled] http/2 stream closed with error code CANCEL (0x8)'
            }
        ]);
    });

    test('bounds newline-free unclassified stderr tails', async () => {
        const transport = await AcpStdioTransport.create({ command: 'agent' });
        const proc = (transport as unknown as { process: {
            stderr: { on: ReturnType<typeof vi.fn> };
        } }).process;
        const handlers = (proc.stderr.on as ReturnType<typeof vi.fn>).mock.calls
            .filter((call) => call[0] === 'data')
            .map((call) => call[1] as (value: string) => void);

        for (const handler of handlers) handler('x'.repeat(20_000));

        const buffer = (transport as unknown as { stderrParseBuffer: string }).stderrParseBuffer;
        expect(buffer.length).toBeLessThanOrEqual(8_000);
    });

    test('bounds a stalled stdin dispatch and rejects both promises', async () => {
        vi.useFakeTimers();
        try {
            const transport = await AcpStdioTransport.create({ command: 'gemini' });
            const request = transport.sendRequestWithDispatch('session/prompt', {}, {
                timeoutMs: Infinity,
                dispatchTimeoutMs: 10
            });
            let dispatchError: unknown;
            let completedError: unknown;
            const dispatch = request.dispatched.catch((error) => { dispatchError = error; });
            const completed = request.completed.catch((error) => { completedError = error; });
            await vi.advanceTimersByTimeAsync(10);
            await dispatch;
            await completed;
            expect(isAcpIndeterminateError(dispatchError)).toBe(true);
            expect(isAcpIndeterminateError(completedError)).toBe(true);
            await transport.close();
        } finally {
            vi.useRealTimers();
        }
    });

    test('rejects pending requests when stdin.write throws', async () => {
        spawnState.stdinWrite.mockImplementation(() => {
            throw new Error('WritableIterable is closed');
        });

        const transport = await AcpStdioTransport.create({ command: 'gemini' });
        await expect(transport.sendRequest('initialize')).rejects.toThrow('WritableIterable is closed');
        await expect(transport.sendRequest('session/new')).rejects.toThrow('WritableIterable is closed');
    });
});

describe('unsolicited exit', () => {
    afterEach(() => { spawnState.stdinEnd.mockClear(); spawnState.stdinWrite.mockClear(); });

    test('ignores exit during requested close', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const notify = vi.fn();
        transport.onExit(notify);
        const closing = transport.close();
        for (const handler of spawnState.exitHandlers) handler(0, null);
        await closing;
        expect(notify).not.toHaveBeenCalled();
    });

    test('ignores exit after a protocol error during requested close', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const notify = vi.fn();
        transport.onExit(notify);
        const closing = transport.close();
        emitStdout('not-a-json-rpc-frame\n');
        for (const handler of spawnState.exitHandlers) handler(null, 'SIGKILL');
        await closing;
        expect(notify).not.toHaveBeenCalled();
    });

    test.each([true, false])('keeps requests pending until close (listener %s)', async listen => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const notify = vi.fn();
        if (listen) transport.onExit(notify);
        const rejected = vi.fn();
        const request = transport.sendRequest('initialize').catch(rejected);
        for (const handler of spawnState.exitHandlers) {
            handler(1, null);
            handler(1, null);
        }
        await Promise.resolve();
        expect(notify).toHaveBeenCalledTimes(listen ? 1 : 0);
        expect(rejected).not.toHaveBeenCalled();
        for (const handler of spawnState.closeHandlers) handler(1, null);
        await request;
        expect(rejected).toHaveBeenCalledOnce();
    });
});

describe('AcpStdioTransport inbound request lifetime', () => {
    afterEach(() => {
        spawnState.stdinWrite.mockClear();
        spawnState.exitCode = null;
    });

    const frame = (message: object) => emitStdout(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

    test('acknowledges withdrawal of only the matching inbound request once', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const signals = new Map<unknown, AbortSignal>();
        transport.registerRequestHandler('elicitation/create', async (_params, id, signal) => {
            if (!signal) return;
            signals.set(id, signal);
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
            return { action: 'cancel' };
        }, { cancellable: true });
        frame({ method: 'elicitation/create', id: 0 });
        frame({ method: 'elicitation/create', id: '0' });

        frame({ method: '$/cancel_request', params: { requestId: 0 } });
        frame({ method: '$/cancel_request', params: { requestId: 0 } });

        expect(signals.get(0)?.reason).toBe('agent-cancelled');
        expect(signals.get('0')?.aborted).toBe(false);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(spawnState.stdinWrite.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            { jsonrpc: '2.0', id: 0, error: { code: -32800, message: 'Request cancelled' } }
        ]);
        spawnState.closeHandlers[0]!(0, null);
    });

    test('closes all pending inbound requests when the serving connection closes', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const signals: AbortSignal[] = [];
        transport.registerRequestHandler('elicitation/create', async (_params, _id, signal) => {
            if (!signal) return;
            signals.push(signal);
            await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        }, { cancellable: true });
        frame({ method: 'elicitation/create', id: 1 });
        frame({ method: 'elicitation/create', id: 2 });

        spawnState.closeHandlers[0]!(0, null);
        frame({ method: '$/cancel_request', params: { requestId: 1 } });

        expect(signals.map(signal => signal.reason)).toEqual(['connection-closed', 'connection-closed']);
        await Promise.resolve();
        expect(spawnState.stdinWrite).not.toHaveBeenCalled();
    });

    test('leaves a non-cancellable inbound request unaffected by withdrawal', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        let complete!: () => void;
        const handler = vi.fn(async () => {
            await new Promise<void>(resolve => { complete = resolve; });
            return { action: 'accept' };
        });
        transport.registerRequestHandler('elicitation/create', handler);
        frame({ method: 'elicitation/create', id: 0 });
        frame({ method: '$/cancel_request', params: { requestId: 0 } });
        expect(handler).toHaveBeenCalledWith(null, 0, undefined);
        complete();
        await vi.waitFor(() => expect(spawnState.stdinWrite).toHaveBeenCalledTimes(1));
        expect(JSON.parse(spawnState.stdinWrite.mock.calls[0]![0])).toEqual({
            jsonrpc: '2.0', id: 0, result: { action: 'accept' }
        });
        spawnState.closeHandlers[0]!(0, null);
    });

    test('logs requests discarded on duplicate id or after connection close', async () => {
        const debug = vi.spyOn(logger, 'debug');
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const handler = vi.fn(async (_params, _id, signal?: AbortSignal) => {
            await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
        });
        transport.registerRequestHandler('elicitation/create', handler, { cancellable: true });
        try {
            frame({ method: 'elicitation/create', id: 0 });
            frame({ method: 'elicitation/create', id: 0 });
            spawnState.closeHandlers[0]!(0, null);
            frame({ method: 'elicitation/create', id: 1 });

            expect(handler).toHaveBeenCalledOnce();
            expect(debug).toHaveBeenCalledWith(expect.stringContaining('duplicate inbound request'), { id: 0 });
            expect(debug).toHaveBeenCalledWith(expect.stringContaining('closed connection'), { id: 1 });
        } finally {
            debug.mockRestore();
        }
    });

    test('ignores late withdrawal after HAPI replied with cancel', async () => {
        const transport = await AcpStdioTransport.create({ command: 'opencode' });
        const signals: AbortSignal[] = [];
        transport.registerRequestHandler('elicitation/create', async (_params, _id, signal) => {
            if (signal) signals.push(signal);
            return { action: 'cancel' };
        }, { cancellable: true });
        frame({ method: 'elicitation/create', id: 0 });
        await vi.waitFor(() => expect(spawnState.stdinWrite).toHaveBeenCalledTimes(1));
        frame({ method: '$/cancel_request', params: { requestId: 0 } });
        frame({ method: 'elicitation/create', id: 0 });
        await vi.waitFor(() => expect(spawnState.stdinWrite).toHaveBeenCalledTimes(2));

        expect(signals.map(signal => signal.aborted)).toEqual([false, false]);
        expect(spawnState.stdinWrite.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
            { jsonrpc: '2.0', id: 0, result: { action: 'cancel' } },
            { jsonrpc: '2.0', id: 0, result: { action: 'cancel' } }
        ]);
        spawnState.closeHandlers[0]!(0, null);
    });
});
