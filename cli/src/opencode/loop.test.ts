import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageQueue2, type CollectedQueueBatch } from '@/utils/MessageQueue2';
import { opencodeRemoteLauncher } from './opencodeRemoteLauncher';
import type { OpencodeMode } from './types';

const harness = vi.hoisted(() => ({
    runLocalRemoteArgs: [] as Array<Record<string, unknown>>,
    localCalls: [] as Array<{ opts: unknown }>,
    remoteCalls: [] as Array<{ opts: unknown }>,
    remoteReasons: [] as Array<'switch' | 'exit' | 'replace'>
}));

vi.mock('@/agent/loopBase', () => ({
    runLocalRemoteSession: vi.fn(async (opts: Record<string, unknown>) => {
        harness.runLocalRemoteArgs.push(opts);
    })
}));

vi.mock('./opencodeLocalLauncher', () => ({
    opencodeLocalLauncher: vi.fn(async (_instance: unknown, opts: unknown) => {
        harness.localCalls.push({ opts });
        return 'exit';
    })
}));

vi.mock('./opencodeRemoteLauncher', () => ({
    opencodeRemoteLauncher: vi.fn(async (_instance: unknown, opts: unknown) => {
        harness.remoteCalls.push({ opts });
        return harness.remoteReasons.shift() ?? 'exit';
    })
}));

// loop.ts constructs a real OpencodeSession internally (not injectable) —
// mock it so this test exercises only opencodeLoop's own glue logic (option
// forwarding + the compact-availability reset below), not the full
// AgentSessionBase construction contract.
vi.mock('./session', () => ({
    OpencodeSession: vi.fn().mockImplementation(function (this: { onSessionFound: () => void }) {
        this.onSessionFound = vi.fn();
    })
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        getLogPath: () => '/tmp/hapi-loop-test.log'
    }
}));

import { opencodeLoop } from './loop';

function baseOpts(overrides: Record<string, unknown> = {}) {
    return {
        path: '/tmp/hapi-loop-test',
        messageQueue: {} as never,
        session: { rpcHandlerManager: {} } as never,
        api: {} as never,
        onModeChange: vi.fn(),
        hookServer: { port: 1234, stop: vi.fn() } as never,
        hookUrl: 'http://127.0.0.1:1234/hook/opencode',
        ...overrides
    };
}

describe('opencodeLoop compact availability wiring', () => {
    it.each(['local', 'remote'] as const)('publishes a resumed native id immediately only for %s entry', async startingMode => {
        await opencodeLoop(baseOpts({ startingMode, resumeSessionId: 'native-resume' }) as Parameters<typeof opencodeLoop>[0]);
        const { session } = harness.runLocalRemoteArgs.at(-1) as { session: { onSessionFound: ReturnType<typeof vi.fn> } };
        if (startingMode === 'local') expect(session.onSessionFound).toHaveBeenCalledWith('native-resume');
        else expect(session.onSessionFound).not.toHaveBeenCalled();
    });
    // Resetting availability to false used to be loop.ts's job, done here in
    // runLocal right before every local-mode entry. That left a window
    // between "a switch/exit was requested" and "runLocal actually ran"
    // where availability was still stale-true — a PR-review round found a
    // /compact slash command arriving in that window could still queue and
    // (via local mode bouncing straight back to remote to drain a non-empty
    // queue) end up running despite the user having already asked to leave
    // remote mode. The reset now happens as early as possible on the
    // *leaving-remote* side instead (OpencodeRemoteLauncher's
    // onLeavingRemote() override, called from RemoteLauncherBase's
    // requestExit()/start()) — see opencodeRemoteLauncher.test.ts's
    // "flips /compact availability to false synchronously..." test for that
    // half of the contract. runLocal here must NOT also reset it: by the
    // time runLocal ever runs, the prior remote launcher's promise (and
    // therefore its onLeavingRemote() call) has already resolved.
    it('does not call onCompactAvailabilityChange from runLocal — availability is already false by the time runLocal runs, reset earlier by the remote launcher leaving', async () => {
        const events: boolean[] = [];

        await opencodeLoop(baseOpts({
            startingMode: 'local',
            onCompactAvailabilityChange: (available: boolean) => events.push(available)
        }) as Parameters<typeof opencodeLoop>[0]);

        const opts = harness.runLocalRemoteArgs[0] as { runLocal: (instance: unknown) => Promise<unknown> };
        expect(opts.runLocal).toBeDefined();

        await opts.runLocal({});

        expect(events).toEqual([]);
        expect(harness.localCalls.length).toBe(1);
    });

    it('forwards onCompactAvailabilityChange unchanged to the remote launcher', async () => {
        const onCompactAvailabilityChange = vi.fn();

        await opencodeLoop(baseOpts({
            startingMode: 'remote',
            onCompactAvailabilityChange
        }) as Parameters<typeof opencodeLoop>[0]);

        const opts = harness.runLocalRemoteArgs.at(-1) as { runRemote: (instance: unknown) => Promise<unknown> };
        await opts.runRemote({});

        expect(harness.remoteCalls.length).toBe(1);
        const remoteOpts = harness.remoteCalls[0]?.opts as { onCompactAvailabilityChange?: unknown };
        expect(remoteOpts.onCompactAvailabilityChange).toBe(onCompactAvailabilityChange);
    });
});

describe('opencodeLoop remote replacement', () => {
    function replacementInstance() {
        const reopen = vi.fn();
        const instance = {
            sessionId: 'acp-session-1' as string | null,
            queue: { isClosed: () => true, reopen, push: vi.fn() }
        };
        const opts = harness.runLocalRemoteArgs.at(-1) as { runRemote: (session: unknown) => Promise<unknown> };
        return { instance, reopen, runRemote: opts.runRemote };
    }

    it('starts a fresh remote launcher for the same native session when the child exits', async () => {
        await opencodeLoop(baseOpts({ startingMode: 'remote' }) as Parameters<typeof opencodeLoop>[0]);
        const remote = replacementInstance();
        harness.remoteCalls.length = 0;
        harness.remoteReasons.push('replace', 'exit');

        await expect(remote.runRemote(remote.instance)).resolves.toBe('exit');

        expect(remote.reopen).toHaveBeenCalledTimes(1);
        expect(harness.remoteCalls).toHaveLength(2);
        expect(harness.remoteCalls[0].opts).not.toHaveProperty('resumeNativeSessionId');
        expect(harness.remoteCalls[1].opts).toMatchObject({ resumeNativeSessionId: 'acp-session-1' });
    });

    it('ends the session instead of replacing when the native session id is unknown', async () => {
        await opencodeLoop(baseOpts({ startingMode: 'remote' }) as Parameters<typeof opencodeLoop>[0]);
        const remote = replacementInstance();
        remote.instance.sessionId = null;
        harness.remoteCalls.length = 0;
        harness.remoteReasons.push('replace');

        await expect(remote.runRemote(remote.instance)).rejects.toThrow('OpenCode stopped');

        expect(harness.remoteCalls).toHaveLength(1);
        expect(remote.reopen).not.toHaveBeenCalled();
    });

    it('ends the session instead of replacing when a Stop or teardown reset already emptied the queue', async () => {
        await opencodeLoop(baseOpts({ startingMode: 'remote' }) as Parameters<typeof opencodeLoop>[0]);
        const remote = replacementInstance();
        remote.instance.queue.isClosed = () => false;
        harness.remoteCalls.length = 0;
        harness.remoteReasons.push('replace');

        await expect(remote.runRemote(remote.instance)).rejects.toThrow('OpenCode stopped');

        expect(harness.remoteCalls).toHaveLength(1);
        expect(remote.reopen).not.toHaveBeenCalled();
    });

    afterEach(() => {
        harness.remoteCalls.length = 0;
        harness.remoteReasons.length = 0;
    });
});

describe('opencodeLoop replacement queue handoff', () => {
    const plainMode: OpencodeMode = { permissionMode: 'default' };
    const clearMode: OpencodeMode = { permissionMode: 'default', operation: 'clear' };

    type SuccessorObservation = {
        resumeNativeSessionId?: string;
        prompts: Array<CollectedQueueBatch<OpencodeMode>>;
    };

    /**
     * Drives one replacement through opencodeLoop: the first launcher is the
     * one whose child exited (it closes the shared queue during teardown and
     * answers 'replace'), the second is the successor, which dequeues whatever
     * the handoff left for its first prompt.
     */
    async function runReplacement(
        instance: { sessionId: string | null; queue: MessageQueue2<OpencodeMode> },
        expectedPendingLocalIds: string[]
    ): Promise<SuccessorObservation> {
        const queue = instance.queue;
        const launcher = vi.mocked(opencodeRemoteLauncher);
        const originalImplementation = launcher.getMockImplementation()!;
        const observed: SuccessorObservation = { prompts: [] };
        let calls = 0;
        launcher.mockImplementation(async (_session, options) => {
            calls += 1;
            if (calls === 1) {
                queue.close();
                return 'replace';
            }
            expect(queue.isClosed()).toBe(false);
            // The handoff must leave the successor the rows it was handed.
            expect(queue.pendingLocalIds()).toEqual(expectedPendingLocalIds);
            observed.resumeNativeSessionId = options?.resumeNativeSessionId;
            while (queue.size() > 0) {
                const batch = await queue.waitForDeferredBatch();
                if (!batch) break;
                observed.prompts.push(batch);
            }
            return 'exit';
        });
        try {
            await opencodeLoop(baseOpts({ startingMode: 'remote' }) as Parameters<typeof opencodeLoop>[0]);
            const opts = harness.runLocalRemoteArgs.at(-1) as { runRemote: (session: unknown) => Promise<unknown> };
            await expect(opts.runRemote(instance)).resolves.toBe('exit');
        } finally {
            launcher.mockImplementation(originalImplementation);
        }
        return observed;
    }

    it('delivers a prompt queued behind the interrupted turn to the successor', async () => {
        const queue = new MessageQueue2<OpencodeMode>(mode => JSON.stringify(mode));
        queue.push('two', plainMode, 'two-local');
        const instance = { sessionId: 'acp-session-1' as string | null, queue };

        const observed = await runReplacement(instance, ['two-local']);

        expect(observed.resumeNativeSessionId).toBe('acp-session-1');
        expect(observed.prompts).toHaveLength(1);
        expect(observed.prompts[0].message).toBe('two');
        expect(observed.prompts[0].items.map(item => item.localId)).toEqual(['two-local']);
    });

    it('hands the successor a queued /clear in FIFO order so the clear still runs', async () => {
        const queue = new MessageQueue2<OpencodeMode>(mode => JSON.stringify(mode));
        queue.push('one', plainMode, 'one-local');
        queue.pushIsolated('', clearMode, 'clear-local');
        const instance = { sessionId: 'acp-session-1' as string | null, queue };

        const observed = await runReplacement(instance, ['one-local', 'clear-local']);

        expect(observed.prompts).toHaveLength(2);
        expect(observed.prompts[0].message).toBe('one');
        expect(observed.prompts[1].items.map(item => item.localId)).toEqual(['clear-local']);
        expect(observed.prompts[1].mode.operation).toBe('clear');
    });
});
