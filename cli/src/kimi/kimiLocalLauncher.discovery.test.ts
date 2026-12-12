import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Metadata } from '@/api/types';

type FakeChild = EventEmitter & { exitCode: number | null; killed: boolean; pid: number };

const spawnHarness = vi.hoisted(() => ({
    onChild: null as ((child: FakeChild) => void) | null
}));

const spawnMock = vi.hoisted(() => vi.fn(() => {
    const child: FakeChild = Object.assign(new EventEmitter(), {
        exitCode: null,
        killed: false,
        pid: 42424
    });
    spawnHarness.onChild?.(child);
    return child;
}));

const fsHarness = vi.hoisted(() => ({
    onReaddir: null as ((path: string) => Promise<void> | void) | null,
    onStat: null as ((path: string) => Promise<void> | void) | null
}));

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return {
        ...actual,
        readdir: vi.fn(async (...args: Parameters<typeof actual.readdir>) => {
            await fsHarness.onReaddir?.(String(args[0]));
            return actual.readdir(...args);
        }),
        stat: vi.fn(async (...args: Parameters<typeof actual.stat>) => {
            await fsHarness.onStat?.(String(args[0]));
            return actual.stat(...args);
        })
    };
});

vi.mock('cross-spawn', () => ({
    default: spawnMock
}));

vi.mock('@/utils/stdinLifecycle', () => ({
    releaseStdinForChild: vi.fn()
}));

vi.mock('@/ui/terminalState', () => ({
    restoreTerminalState: vi.fn()
}));

const killProcessMock = vi.hoisted(() => vi.fn((child: FakeChild) => {
    if (child.exitCode === null) {
        queueMicrotask(() => {
            if (child.exitCode === null) {
                child.killed = true;
                child.emit('exit', null, 'SIGTERM');
            }
        });
    }
}));

vi.mock('@/utils/process', () => ({
    killProcessByChildProcess: killProcessMock
}));

vi.mock('./utils/kimiWireScanner', () => ({
    createKimiWireScanner: vi.fn(async () => ({ cleanup: async () => {} })),
    convertKimiWireEvent: () => null
}));

vi.mock('./utils/kimiSessionTitleWatcher', () => ({
    createKimiSessionTitleWatcher: vi.fn(async () => ({ cleanup: async () => {} }))
}));

import { kimiLocalLauncher } from './kimiLocalLauncher';
import { encodeKimiWorkDirKey, getKimiStatePath, getKimiWirePath } from './utils/kimiWireLocator';

// A process id far above any realistic pid ceiling: it exists on no platform,
// so a lock naming it can never be proven to belong to the spawned child's subtree.
const FOREIGN_PID = 2 ** 30;

describe('kimiLocalLauncher launch-gated journal discovery', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;

    beforeEach(async () => {
        vi.clearAllMocks();
        spawnHarness.onChild = null;
        fsHarness.onReaddir = null;
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-disc-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        workDir = join(tmpdir(), `kimi-disc-wd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
    });

    afterEach(async () => {
        if (previousHome === undefined) {
            delete process.env.KIMI_CODE_HOME;
        } else {
            process.env.KIMI_CODE_HOME = previousHome;
        }
        for (const dir of [homeDir, workDir]) {
            if (existsSync(dir)) {
                await rm(dir, { recursive: true, force: true });
            }
        }
    });

    async function seedJournal(sessionId: string): Promise<string> {
        const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), sessionId);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        await writeFile(getKimiStatePath(sessionDir), JSON.stringify({ workDir }));
        await writeFile(getKimiWirePath(sessionDir), JSON.stringify({ type: 'metadata', protocol_version: '1.4' }) + '\n');
        return sessionDir;
    }

    async function seedLock(sessionId: string, pid: number, startedAt: number = Date.now(), hostname: string = osHostname()): Promise<void> {
        const lockDir = join(homeDir, 'locks', 'sessions');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, `${sessionId}.lock`), JSON.stringify({
            version: 1,
            token: `${pid}:00000000-0000-4000-8000-000000000000`,
            pid,
            hostname,
            startedAt,
            clientIdentity: 'kimi_code_cli'
        }));
    }

    function createSession(overrides: {
        sessionId?: string | null;
        queueSize?: number;
        startedBy?: 'runner' | 'terminal';
        startingMode?: 'local' | 'remote';
    } = {}) {
        const publishedIds: string[] = [];
        let metadata: Metadata = { path: workDir, host: 'localhost' };
        let onQueueMessage: ((...args: unknown[]) => void) | null = null;
        const recordLocalLaunchFailure = vi.fn();
        const session = {
            path: workDir,
            sessionId: overrides.sessionId ?? null,
            startedBy: overrides.startedBy ?? ('runner' as const),
            startingMode: overrides.startingMode ?? ('remote' as const),
            queue: {
                size: () => overrides.queueSize ?? 0,
                reset: () => {},
                setOnMessage: (cb: ((...args: unknown[]) => void) | null) => {
                    onQueueMessage = cb;
                }
            },
            client: {
                rpcHandlerManager: { registerHandler: () => {} },
                getMetadata: () => metadata,
                updateMetadata: (handler: (current: Metadata) => Metadata) => {
                    metadata = handler(metadata);
                },
                sendClaudeSessionMessage: vi.fn()
            },
            getPermissionMode: () => 'default',
            onSessionFound: (sessionId: string) => {
                publishedIds.push(sessionId);
            },
            sendUserMessage: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn(),
            recordLocalLaunchFailure
        };
        const triggerQueuedMessage = () => {
            onQueueMessage?.();
        };
        return { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage };
    }

    it('does not bind a fresh foreign journal when spawn fails before emitting spawn', async () => {
        const { session, publishedIds, recordLocalLaunchFailure } = createSession();
        spawnHarness.onChild = (child) => {
            void (async () => {
                await seedJournal('session_foreign-on-enoent');
                child.emit('error', Object.assign(new Error('spawn kimi ENOENT'), { code: 'ENOENT' }));
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('does not bind a fresh foreign journal on Windows-style spawn followed by immediate non-zero exit', async () => {
        const { session, publishedIds, recordLocalLaunchFailure } = createSession();
        spawnHarness.onChild = (child) => {
            void (async () => {
                // On Windows (shell: true), cmd.exe emits 'spawn' even when
                // `kimi` is missing from PATH and then exits immediately with code 1.
                await seedJournal('session_foreign-on-win-exit');
                child.emit('spawn');
                await new Promise((resolve) => setTimeout(resolve, 20));
                child.exitCode = 1;
                child.emit('exit', 1, null);
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('does no baseline file work and binds nothing when switching before launch', async () => {
        await seedJournal('session_preexisting-resume');
        const { session, publishedIds } = createSession({
            sessionId: 'session_preexisting-resume',
            queueSize: 1
        });

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('switch');
        expect(spawnMock).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('returns switch promptly when a queued prompt aborts preparation blocked on workspace readdir', async () => {
        const { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage } = createSession();
        const workspaceDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir));

        let enteredPrepare!: () => void;
        const prepareEntered = new Promise<void>((resolve) => { enteredPrepare = resolve; });
        let releasePrepare!: () => void;
        const prepareGate = new Promise<void>((resolve) => { releasePrepare = resolve; });
        fsHarness.onReaddir = async (dirPath) => {
            if (dirPath === workspaceDir) {
                enteredPrepare();
                await prepareGate;
            }
        };

        const runPromise = kimiLocalLauncher(session as never, {});
        await prepareEntered;
        triggerQueuedMessage();

        const exitReason = await runPromise;

        expect(exitReason).toBe('switch');
        expect(spawnMock).not.toHaveBeenCalled();
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
        releasePrepare();
    });

    it('does not bind a foreign journal on a fast clean exit before the first poll', async () => {
        const { session, publishedIds, recordLocalLaunchFailure } = createSession({
            startedBy: 'terminal',
            startingMode: 'local'
        });
        spawnHarness.onChild = (child) => {
            void (async () => {
                // Child spawns and exits cleanly in 20ms without creating a journal,
                // while an independent Kimi process creates the sole new journal
                // in the same workspace before the 500ms poll interval.
                await Promise.resolve();
                child.emit('spawn');
                await seedJournal('session_foreign-on-fast-exit');
                await new Promise((resolve) => setTimeout(resolve, 20));
                child.exitCode = 0;
                child.emit('exit', 0, null);
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('exit');
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('does not bind an unbound foreign journal when a post-spawn handoff aborts before the first poll', async () => {
        const { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage } = createSession({
            startedBy: 'terminal',
            startingMode: 'local'
        });
        spawnHarness.onChild = (child) => {
            void (async () => {
                // Child genuinely spawns, then a separate Kimi process creates
                // the only new workspace journal before the 500ms poll interval.
                // A queued web prompt triggers a switch and aborts the child.
                await Promise.resolve();
                child.emit('spawn');
                await seedJournal('session_foreign-on-handoff');
                await new Promise((resolve) => setTimeout(resolve, 20));
                triggerQueuedMessage();
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('discards an in-flight interval poll when a switch interrupts while awaiting filesystem I/O', async () => {
        const { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage } = createSession({
            startedBy: 'terminal',
            startingMode: 'local'
        });
        const workspaceDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir));

        let pollEntered!: () => void;
        const pollReady = new Promise<void>((resolve) => { pollEntered = resolve; });
        let releasePoll!: () => void;
        const pollGate = new Promise<void>((resolve) => { releasePoll = resolve; });

        let workspaceReaddirCount = 0;
        fsHarness.onReaddir = async (dirPath) => {
            if (dirPath !== workspaceDir) return;
            workspaceReaddirCount += 1;
            // Call 1 is locator.prepare(); call 2 is the first active interval poll.
            if (workspaceReaddirCount === 2) {
                pollEntered();
                await pollGate;
            }
        };

        spawnHarness.onChild = (child) => {
            void (async () => {
                await Promise.resolve();
                child.emit('spawn');
                await seedJournal('session_foreign-during-poll');
            })();
        };

        const runPromise = kimiLocalLauncher(session as never, {});
        await pollReady;

        // While the active poll is awaiting filesystem I/O, a queued web prompt
        // triggers BaseLocalLauncher's switch handler.
        triggerQueuedMessage();
        releasePoll();

        const exitReason = await runPromise;

        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });

    it('returns switch promptly when a queued prompt aborts a poll blocked on the resumed journal stat', async () => {
        const { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage } = createSession({
            sessionId: 'session_abort-stat',
            startedBy: 'terminal',
            startingMode: 'local'
        });
        const sessionDir = await seedJournal('session_abort-stat');
        const wirePath = getKimiWirePath(sessionDir);
        await seedLock('session_abort-stat', 42424);

        let statEntered!: () => void;
        const statReady = new Promise<void>((resolve) => { statEntered = resolve; });
        let releaseStat!: () => void;
        const statGate = new Promise<void>((resolve) => { releaseStat = resolve; });
        fsHarness.onStat = async (path) => {
            if (path === wirePath) {
                statEntered();
                await statGate;
            }
        };

        spawnHarness.onChild = (child) => {
            void (async () => {
                await Promise.resolve();
                child.emit('spawn');
            })();
        };

        const runPromise = kimiLocalLauncher(session as never, {});
        await statReady;
        triggerQueuedMessage();

        // The launcher must resolve to switch without waiting for the gated stat.
        const exitReason = await runPromise;
        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
        releaseStat();
    });

    it('binds its journal during an active poll and proceeds with switch using that id', async () => {
        const { session, publishedIds, recordLocalLaunchFailure, triggerQueuedMessage } = createSession({
            startedBy: 'terminal',
            startingMode: 'local'
        });
        const originalOnSessionFound = session.onSessionFound;
        session.onSessionFound = (sessionId: string) => {
            originalOnSessionFound(sessionId);
            // A normal web prompt arrives right after active polling binds the session.
            triggerQueuedMessage();
        };

        spawnHarness.onChild = (child) => {
            void (async () => {
                await Promise.resolve();
                child.emit('spawn');
                await seedJournal('session_active-poll-then-switch');
                await seedLock('session_active-poll-then-switch', child.pid);
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(publishedIds).toEqual(['session_active-poll-then-switch']);
        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).not.toHaveBeenCalled();
    });

    it('does not bind a foreign journal with its own session lock while the local launch fails', async () => {
        const { session, publishedIds, recordLocalLaunchFailure } = createSession();
        spawnHarness.onChild = (child) => {
            void (async () => {
                await Promise.resolve();
                child.emit('spawn');
                // An independent Kimi process creates the only fresh journal in
                // this workspace and holds its session lock for it.
                await seedJournal('session_foreign-with-lock');
                await seedLock('session_foreign-with-lock', FOREIGN_PID);
                // Stay alive past one poll interval, then fail the launch.
                await new Promise((resolve) => setTimeout(resolve, 700));
                child.exitCode = 1;
                child.emit('exit', 1, null);
            })();
        };

        const exitReason = await kimiLocalLauncher(session as never, {});

        expect(exitReason).toBe('switch');
        expect(recordLocalLaunchFailure).toHaveBeenCalled();
        expect(publishedIds).toEqual([]);
    });
});
