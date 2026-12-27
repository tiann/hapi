import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { Session } from './session';
import { claudeBatchModeHash, type EnhancedMode } from './loop';

// claudeRemote() wraps the actual Claude Agent SDK subprocess spawn (the
// external-process boundary for this launcher) -- mock it the same way
// cursorLegacyRemoteLauncher.test.ts mocks `spawn`, rather than mocking any
// internal collaborator.
const claudeRemoteMock = vi.fn();

vi.mock('./claudeRemote', () => ({
    claudeRemote: (opts: unknown) => claudeRemoteMock(opts)
}));

vi.mock('./ensureClaudeColdResume', () => ({
    maybeReconstituteClaudeTranscriptBeforeLaunch: async () => ({ status: 'present' as const })
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        debugLargeJson: vi.fn(),
        warn: vi.fn(),
        error: vi.fn()
    }
}));

type RpcHandler = (params: unknown) => Promise<unknown> | unknown;

function makeClient() {
    const handlers = new Map<string, RpcHandler>();
    let agentState: Record<string, unknown> = {};
    return {
        handlers,
        rpcHandlerManager: {
            registerHandler: vi.fn((method: string, handler: RpcHandler) => {
                handlers.set(method, handler);
            })
        },
        updateMetadata: vi.fn(),
        getMetadata: () => ({}),
        updateAgentState: vi.fn((handler: (state: any) => any) => {
            agentState = handler(agentState);
        }),
        sendSessionEvent: vi.fn(),
        sendClaudeSessionMessage: vi.fn(),
        notePendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEcho: vi.fn(),
        discardPendingHubPromptEchoText: vi.fn(),
        sendAgentMessage: vi.fn(),
        keepAlive: vi.fn(),
        emitMessagesConsumed: vi.fn()
    };
}

function makeSession(queue: MessageQueue2<EnhancedMode>, client: ReturnType<typeof makeClient>): Session {
    return new Session({
        api: {} as never,
        client: client as never,
        path: '/tmp/project',
        logPath: '/tmp/log',
        sessionId: null,
        mcpServers: {},
        messageQueue: queue,
        onModeChange: vi.fn(),
        mode: 'remote',
        startedBy: 'runner',
        startingMode: 'remote',
        hookSettingsPath: '/tmp/hooks.json'
    });
}

// Fires the RPC handler registered for `switch` (mirrors a UI-triggered
// switch-to-local request). ClaudeRemoteLauncher.requestExit() sets
// `exitReason` synchronously before awaiting the abort, so calling this
// without awaiting it lets a test deterministically terminate the launcher's
// respawn loop from inside a claudeRemote() mock implementation.
function triggerSwitch(client: ReturnType<typeof makeClient>): void {
    const handler = client.handlers.get(RPC_METHODS.Switch);
    void handler?.(undefined);
}

// True once the launcher has sent the "give up on this message, drop it"
// banner (i.e. the immediate-failure cap fired at least once). Used as an
// *outcome-based* stop condition below, instead of a hardcoded call number --
// if a mutation changes when/whether the cap fires, the number of mock
// invocations before this becomes true changes too, so tests asserting an
// exact call count actually fail under that mutation rather than happening to
// reach the same hardcoded checkpoint regardless of production behavior.
function hasDropBanner(client: ReturnType<typeof makeClient>): boolean {
    return client.sendSessionEvent.mock.calls.some(
        ([event]: any[]) => typeof event?.message === 'string' && event.message.includes('Dropping the queued message')
    );
}

describe('claudeRemoteLauncher launch-failure recovery', () => {
    beforeEach(() => {
        claudeRemoteMock.mockReset();
        process.stdin.isTTY = false;
        process.stdout.isTTY = false;
        process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS = '0';
    });

    afterEach(() => {
        delete process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS;
    });

    it('restores the dequeued message into the queue when claudeRemote throws before onReady', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('hello', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        let queueSizeOnSecondAttempt: number | undefined;
        let restoredMessageText: string | undefined;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount === 1) {
                const msg = await opts.nextMessage();
                expect(msg?.message).toBe('hello');
                throw new Error('spawn failed');
            }

            // Second attempt: inspect queue state directly rather than
            // dequeuing again -- calling nextMessage() here would hang
            // forever under the pre-fix behavior, where the message was
            // silently dropped and nothing will ever push a new one.
            queueSizeOnSecondAttempt = session.queue.size();
            restoredMessageText = session.queue.queue[0]?.message;
            triggerSwitch(client);
            throw new Error('spawn failed again');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(2);
        // The message that was already dequeued+acked on attempt 1 must be
        // restored to the queue before attempt 2, not silently dropped.
        expect(queueSizeOnSecondAttempt).toBe(1);
        expect(restoredMessageText).toBe('hello');
    });

    it('does not restore /compact after its SDK result was accepted', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('/compact', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);
        let callCount = 0;
        let queueSizeOnSecondAttempt: number | undefined;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount === 1) {
                const msg = await opts.nextMessage();
                expect(msg?.message).toBe('/compact');
                opts.onResultAccepted();
                throw new Error('stream failed after compact result');
            }

            queueSizeOnSecondAttempt = session.queue.size();
            triggerSwitch(client);
            throw new Error('stop test');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(2);
        expect(queueSizeOnSecondAttempt).toBe(0);
    });

    it.each(['/compact', '/clear'])('delivers %s alone to the running Claude process', async (command) => {
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        const client = makeClient();
        const session = makeSession(queue, client);
        session.sessionId = 'native-before-clear';
        const mode: EnhancedMode = { permissionMode: 'default' };
        queue.push('first', mode, 'first');
        const delivered: Array<string | undefined> = [];

        claudeRemoteMock.mockImplementationOnce(async (opts) => {
            delivered.push((await opts.nextMessage())?.message);
            await opts.onReady();
            queue.pushIsolated(command, mode, 'command');
            queue.push('follow-up', mode, 'follow-up');
            const next = await opts.nextMessage(true);
            delivered.push(next?.message);
            if (!next) return;
            expect(session.handleRemoteClearHook?.(session.sessionId!) ?? false).toBe(command === '/clear');
            opts.onResultAccepted();
            expect(session.handleRemoteClearHook?.(session.sessionId!) ?? false).toBe(false);
            await opts.onReady();
            delivered.push((await opts.nextMessage())?.message);
            triggerSwitch(client);
        }).mockImplementationOnce(async () => {
            triggerSwitch(client);
        });

        try {
            const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
            await claudeRemoteLauncher(session);
            expect(delivered).toEqual(['first', command, 'follow-up']);
            expect(claudeRemoteMock).toHaveBeenCalledTimes(1);
        } finally {
            session.stopKeepAlive();
        }
    });

    it.each([
        { command: '/clear', args: ['--disable-slash-commands'], correlated: true },
        { command: '/compact', args: [], correlated: false },
        { command: '/clear', args: [], correlated: false }
    ])('keeps the restart path for $command with args $args and correlation $correlated', async ({ command, args, correlated }) => {
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        const client = makeClient();
        const session = makeSession(queue, client);
        session.claudeArgs = args;
        const mode: EnhancedMode = { permissionMode: 'default' };
        queue.push('first', mode, 'first');
        const delivered: Array<string | undefined> = [];

        claudeRemoteMock.mockImplementationOnce(async (opts) => {
            delivered.push((await opts.nextMessage())?.message);
            await opts.onReady();
            queue.pushIsolated(command, mode, 'command');
            const next = await opts.nextMessage(correlated);
            delivered.push(next?.message);
            if (next) triggerSwitch(client);
        }).mockImplementationOnce(async (opts) => {
            delivered.push((await opts.nextMessage())?.message);
            triggerSwitch(client);
        });

        try {
            const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
            await claudeRemoteLauncher(session);
            expect(delivered).toEqual(['first', undefined, command]);
        } finally {
            session.stopKeepAlive();
        }
    });

    it.each(['isolated', 'timed-out', 'alias'])('keeps a %s clear confirmed by the hook before stream exit', async (scenario) => {
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        const client = makeClient();
        const session = makeSession(queue, client);
        session.sessionId = 'native-before-clear';
        session.claudeArgs = ['--resume', 'native-before-clear'];
        session.onConversationReset = vi.fn();
        const mode: EnhancedMode = { permissionMode: 'default' };
        queue.push('first', mode, 'first');
        const command = scenario === 'alias' ? '/reset' : '/clear';
        const delivered: Array<string | undefined> = [];
        let restartId: string | null = null;
        let confirmedHookId: string | undefined;

        claudeRemoteMock.mockImplementationOnce(async (opts) => {
            delivered.push((await opts.nextMessage())?.message);
            await opts.onReady();
            if (scenario === 'alias') {
                queue.push(command, mode, 'command');
            } else {
                queue.pushIsolated(command, mode, 'command');
            }
            delivered.push((await opts.nextMessage(true))?.message);
            queue.push('follow-up', mode, 'follow-up');
            if (scenario === 'timed-out') {
                opts.onResultAccepted?.(true);
                await opts.onReady('Waiting for Claude to exit');
            }
            session.handleRemoteClearHook?.('native-after-clear');
            confirmedHookId = opts.getClearHookSessionId?.();
            throw new Error('stream ended after native clear');
        }).mockImplementationOnce(async (opts) => {
            restartId = opts.sessionId;
            delivered.push((await opts.nextMessage())?.message);
            triggerSwitch(client);
        });

        try {
            const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
            await claudeRemoteLauncher(session);
            expect(restartId).toBe('native-after-clear');
            expect(confirmedHookId).toBe('native-after-clear');
            expect(delivered).toEqual(['first', command, 'follow-up']);
            expect(session.claudeArgs).toBeUndefined();
            expect(session.onConversationReset).toHaveBeenCalledTimes(1);
        } finally {
            session.stopKeepAlive();
        }
    });

    it('starts the next stream with a follow-up collected just before clean exit', async () => {
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        const client = makeClient();
        const session = makeSession(queue, client);
        const mode: EnhancedMode = { permissionMode: 'default' };
        queue.push('first', mode, 'first-id');

        claudeRemoteMock.mockImplementationOnce(async (opts) => {
            expect((await opts.nextMessage())?.message).toBe('first');
            await opts.onReady();
            queue.pushIsolated('/clear', mode, 'clear-id');
            queue.push('follow-up', mode, 'follow-up-id');
            expect((await opts.nextMessage(true))?.message).toBe('/clear');
            opts.onSessionReset('new-session');
            opts.onSessionFound('new-session');
            await opts.onReady('Context was reset', undefined, 0);
            expect((await opts.nextMessage(true))?.message).toBe('follow-up');
            opts.onInputUndelivered();
        }).mockImplementationOnce(async (opts) => {
            const localIds = queue.queue.map(({ localId }) => localId);
            const next = queue.size() > 0 ? await opts.nextMessage() : null;
            triggerSwitch(client);
            expect(localIds).toEqual(['follow-up-id']);
            expect(opts.sessionId).toBe('new-session');
            expect(next?.message).toBe('follow-up');
        });

        try {
            const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
            await claudeRemoteLauncher(session);
            expect(claudeRemoteMock).toHaveBeenCalledTimes(2);
        } finally {
            session.stopKeepAlive();
        }
    });

    it('sends the result carrier before compact completion and ready', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('/compact', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);
        const wireOrder: string[] = [];

        client.sendClaudeSessionMessage.mockImplementation((logMessage: any) => {
            if (logMessage.type === 'system' && logMessage.subtype === 'turn_duration') {
                wireOrder.push('result');
            }
        });
        client.sendSessionEvent.mockImplementation((event: any) => {
            if (event?.type === 'message' && event.message === 'Compaction completed') {
                wireOrder.push('completion');
            }
            if (event?.type === 'ready') {
                wireOrder.push('ready');
            }
        });

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            const input = await opts.nextMessage();
            expect(input?.message).toBe('/compact');
            opts.onMessage({
                type: 'result',
                subtype: 'success',
                num_turns: 1,
                total_cost_usd: 0,
                duration_ms: 1,
                duration_api_ms: 1,
                is_error: false,
                session_id: 's-1'
            });
            await opts.onReady('Compaction completed');
            triggerSwitch(client);
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(wireOrder).toEqual(['result', 'completion', 'ready']);
    });

    it('restores a joined batch as separate items with each original localId and order preserved', async () => {
        // MessageQueue2.collectBatch() joins same-mode messages into a single
        // `message` string for the SDK (`sameModeMessages.join('\n')`), but
        // still tracks each original item's localId for the ack it fires.
        // Restoring the joined string as one new queue item would silently
        // drop both original localIds, orphaning the retried prompt from its
        // hub row (and from cancel-by-localId). The restore must unshift each
        // original item individually, in reverse order, so the queue ends up
        // with the same two items in the same order with their own localIds
        // intact.
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('first', { permissionMode: 'default' }, 'local-id-1');
        queue.push('second', { permissionMode: 'default' }, 'local-id-2');

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        let queueItemsOnSecondAttempt: Array<{ message: string; localId: string | undefined }> | undefined;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount === 1) {
                const msg = await opts.nextMessage();
                // Joined for the SDK, as before -- this part of the contract
                // does not change.
                expect(msg?.message).toBe('first\nsecond');
                throw new Error('spawn failed');
            }

            queueItemsOnSecondAttempt = session.queue.queue.map((item) => ({
                message: item.message,
                localId: item.localId
            }));
            triggerSwitch(client);
            throw new Error('spawn failed again');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(2);
        expect(queueItemsOnSecondAttempt).toEqual([
            { message: 'first', localId: 'local-id-1' },
            { message: 'second', localId: 'local-id-2' }
        ]);
    });

    it('applies backoff between immediate failures and drops the message after repeated immediate failures instead of spinning forever', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        const client = makeClient();
        const session = makeSession(queue, client);

        const BACKOFF_MS = 50;
        process.env.CLAUDE_REMOTE_RESPAWN_BACKOFF_MS = String(BACKOFF_MS);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async () => {
            callCount += 1;
            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                // Outcome-based stop: the cap already fired on a previous
                // attempt (proven by the drop banner), or the safety valve
                // tripped because it never did.
                triggerSwitch(client);
            }
            throw new Error('deterministic launch failure');
        });

        const start = Date.now();
        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);
        const elapsed = Date.now() - start;

        // 3 consecutive immediate failures hit the cap and drop the message
        // on call 3 (2 backoff waits happen first, between calls 1->2 and
        // 2->3; the cap-triggered drop on call 3 does not itself back off).
        // Call 4 observes the drop banner and ends the test. This is an
        // exact count, not a loose upper bound -- if the cap value or the
        // reachedReadyThisAttempt gating regresses, this number changes.
        expect(callCount).toBe(4);
        expect(elapsed).toBeGreaterThanOrEqual(2 * BACKOFF_MS);
        expect(elapsed).toBeLessThan(5_000);

        const messages = client.sendSessionEvent.mock.calls.map(([event]: any[]) => event);
        const dropBanner = messages.find(
            (event: any) => typeof event.message === 'string' && event.message.includes('Dropping the queued message')
        );
        expect(dropBanner).toBeDefined();
        expect(dropBanner!.message).toContain('3 times in a row');
    });

    it('resets the immediate-failure streak once onReady fires even if that same attempt later throws', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                triggerSwitch(client);
                throw new Error('ending test');
            }

            if (callCount === 1) {
                // Immediate failure, never reaches ready.
                throw new Error('first attempt failure');
            }
            if (callCount === 2) {
                // Reaches onReady this attempt (a real turn happened), then
                // still throws -- this must reset the immediate-failure
                // streak, because the failure is no longer "immediate".
                opts.onReady();
                throw new Error('second attempt failure post-ready');
            }

            // A brand new streak of deterministic immediate failures begins
            // here. If call 2's reset did not happen, the streak would
            // already be at 2 after call 2 and the cap would fire one call
            // sooner.
            throw new Error('post-reset streak failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // call 1 = 1 immediate failure (streak -> 1)
        // call 2 = reaches onReady, then throws -> streak resets to 0 (NOT
        //   counted as an immediate failure despite throwing)
        // calls 3-5 = a fresh streak of 3 immediate failures -> cap fires on
        //   call 5, drop banner sent
        // call 6 = observes the drop banner and ends the test
        // This is an exact count: if the reset in call 2 did not happen, the
        // cap would fire on call 4 instead (5 total calls, not 6).
        expect(callCount).toBe(6);
    });

    it('resets the immediate-failure streak on a successful attempt that delivers a message but never reaches onReady', async () => {
        // claudeRemote.ts's /clear handling delivers the queued message to
        // the SDK (a real nextMessage() call, not a no-op park), then calls
        // onSessionReset()/onCompletionEvent() and returns successfully --
        // WITHOUT ever calling onReady(). onReady alone can't tell that apart
        // from a trivial no-op completion (the park-then-return-null case the
        // livelock fix guards against), so the reset must also fire on
        // "a message was actually delivered this attempt", not only on
        // "onReady fired this attempt".
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('/clear', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                triggerSwitch(client);
                throw new Error('ending test');
            }

            if (callCount === 1) {
                // Immediate failure, never reaches ready.
                throw new Error('first attempt failure');
            }
            if (callCount === 2) {
                // Immediate failure again -- streak is now 2, one away from
                // the cap.
                throw new Error('second attempt failure');
            }
            if (callCount === 3) {
                // Mirrors claudeRemote.ts's /clear handling: the message is
                // delivered (a real nextMessage() call), then the attempt
                // returns successfully without calling onReady.
                await opts.nextMessage();
                return;
            }

            // A brand new streak of deterministic immediate failures begins
            // here. If call 3's successful /clear did not reset the streak,
            // it would still be at 2 and this single failure would already
            // hit the cap.
            throw new Error('post-clear streak failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // call 1, 2 = 2 immediate failures (streak -> 2)
        // call 3 = delivers /clear, completes successfully without onReady ->
        //   streak resets to 0
        // calls 4-6 = a fresh streak of 3 immediate failures -> cap fires on
        //   call 6, drop banner sent
        // call 7 = observes the drop banner and ends the test
        // This is an exact count: if call 3 did not reset the streak, the cap
        // would fire on call 4 instead (5 total calls, not 7), and the drop
        // banner would falsely claim "3 times in a row" after just 1 failure
        // past the successful /clear.
        expect(callCount).toBe(7);
    });

    it('does not livelock when an isolated message repeatedly hits a deterministic launch failure', async () => {
        // Reproduces the hostile-review probe: an isolated message (e.g.
        // /compact, /clear) that keeps hitting a deterministic launch
        // failure oscillates between two nextMessage() shapes every other
        // attempt -- parked into `pending` (returns null, attempt ends
        // without throwing) vs. handed to the SDK from `pending` (attempt
        // throws). If the immediate-failure streak were reset on every
        // non-throwing attempt (rather than gated on reachedReadyThisAttempt),
        // this oscillation would reset the streak every other attempt and the
        // cap would never fire.
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.pushIsolated('/compact', { permissionMode: 'default' });

        const client = makeClient();
        const session = makeSession(queue, client);

        let callCount = 0;
        const SAFETY_CUTOFF = 20;

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;

            if (hasDropBanner(client) || callCount > SAFETY_CUTOFF) {
                // Outcome-based stop: cap already fired (or the safety valve
                // tripped because it never did) -- stop here instead of
                // hanging on session.queue.waitForMessagesAndGetAsString()
                // blocking forever on the now-empty, non-closed queue.
                triggerSwitch(client);
                throw new Error('ending test');
            }

            // Mirror claudeRemote.ts's real "get initial message" step
            // (`initial = await opts.nextMessage(); if (!initial) return;`)
            // instead of a scripted per-call script, so the actual
            // pending/isolate parking logic in claudeRemoteLauncher.ts's
            // nextMessage() drives the oscillation, exactly as it does live.
            const initial = await opts.nextMessage();
            if (!initial) {
                return;
            }
            throw new Error('deterministic launch failure');
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        // Must terminate via the cap+drop path well under the safety cutoff
        // -- if the reset gating regresses, this livelocks the
        // immediate-failure counter at 1<->0 forever and hits the cutoff
        // instead (the probe that found this bug observed 25 attempts with
        // the cap never firing).
        expect(callCount).toBeLessThan(SAFETY_CUTOFF);
        expect(hasDropBanner(client)).toBe(true);
    });

    it('restores a parked pending batch into the queue when the launcher exits on switch', async () => {
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('first', { permissionMode: 'bypassPermissions' }, 'local-id-1');
        queue.push('second', { permissionMode: 'bypassPermissions' }, 'local-id-2');

        const client = makeClient();
        const session = makeSession(queue, client);
        session.claudeArgs = ['--resume', 'source-id', '--fork-session', '--resume-session-at', 'fork-boundary'];

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            // Seed a different mode on the running attempt or park via isolate:
            // here we park via an isolate batch or mode mismatch by delivering
            // a mode mismatch against a resume-at spawn whose modeHash was
            // seeded before a mode-changed batch arrived.
            const initial = await opts.nextMessage();
            expect(initial?.message).toBe('first\nsecond');
            // Push a mode-changed follow-up batch that nextMessage() parks into
            // `pending` and returns null for, then switch before Attempt 2 runs.
            queue.push('parked-a', { permissionMode: 'plan' }, 'parked-1');
            queue.push('parked-b', { permissionMode: 'plan' }, 'parked-2');
            const second = await opts.nextMessage();
            expect(second).toBeNull();
            expect(session.queue.size()).toBe(0);
            triggerSwitch(client);
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        const exitReason = await claudeRemoteLauncher(session);

        expect(exitReason).toBe('switch');
        expect(session.queue.queue.map((item) => ({
            message: item.message,
            localId: item.localId
        }))).toEqual([
            { message: 'parked-a', localId: 'parked-1' },
            { message: 'parked-b', localId: 'parked-2' }
        ]);
    });

    it('drops the failing head batch instead of looping forever when a resume-at spawn fails before nextMessage()', async () => {
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        queue.push('bad message', { permissionMode: 'default', model: 'broken-model' }, 'bad-local-id');
        queue.push('good message', { permissionMode: 'default', model: 'working-model' }, 'good-local-id');

        const client = makeClient();
        const session = makeSession(queue, client);
        session.claudeArgs = ['--resume', 'source-id', '--fork-session', '--resume-session-at', 'fork-boundary'];

        let callCount = 0;
        const SAFETY_CUTOFF = 20;
        const deliveredMessages: string[] = [];

        claudeRemoteMock.mockImplementation(async (opts: any) => {
            callCount += 1;
            if (callCount > SAFETY_CUTOFF) {
                triggerSwitch(client);
                throw new Error('safety cutoff exceeded');
            }
            // Mirrors awaitingResumeAtInit in claudeRemote.ts: query() spawns
            // with bootstrapMode BEFORE opts.nextMessage() is called.
            if (opts.bootstrapMode?.model === 'broken-model') {
                throw new Error('invalid model broken-model');
            }
            const initial = await opts.nextMessage();
            if (initial) {
                deliveredMessages.push(initial.message);
            }
            triggerSwitch(client);
        });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(callCount).toBe(4);
        expect(hasDropBanner(client)).toBe(true);
        expect(deliveredMessages).toEqual(['good message']);
    });

    it('rejects a minted id on relaunch after a fresh adopt', async () => {
        const fresh = 'cccccccc-3333-4333-8333-333333333333';
        const minted = 'dddddddd-4444-4444-8444-444444444444';
        const queue = new MessageQueue2<EnhancedMode>((mode) => JSON.stringify(mode));
        queue.push('first', { permissionMode: 'default' });
        const client = makeClient();
        const session = makeSession(queue, client);

        claudeRemoteMock
            .mockImplementationOnce(async (opts: any) => {
                expect((await opts.nextMessage())?.message).toBe('first');
                opts.onSessionFound(fresh);
                await opts.onReady();
                queue.push('second', { permissionMode: 'auto' });
                await opts.nextMessage();
            })
            .mockImplementationOnce(async (opts: any) => {
                expect(opts.sessionId).toBe(fresh);
                opts.onSessionFound(minted);
                triggerSwitch(client);
            });

        const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
        await claudeRemoteLauncher(session);

        expect(session.getClaudeResumeSessionId()).toBe(fresh);
        expect(session.sessionId).toBe(minted);
    });

    it('rotates a remote /clear replacement without dropping the durable pointer', async () => {
        const previous = 'c66b46bc-7647-491a-9cd4-06ba640b9910';
        const replacement = 'dddddddd-4444-4444-8444-444444444444';
        const queue = new MessageQueue2<EnhancedMode>(claudeBatchModeHash);
        let metadata: Record<string, unknown> = { claudeSessionId: previous };
        const snapshots: Array<Record<string, unknown>> = [];
        const client = {
            ...makeClient(),
            updateMetadata: vi.fn((handler: (meta: Record<string, unknown>) => Record<string, unknown>) => {
                metadata = handler({ ...metadata });
                snapshots.push({ ...metadata });
                return metadata;
            }),
            getMetadata: () => metadata
        };
        const session = new Session({
            api: {} as never,
            client: client as never,
            path: '/tmp/project',
            logPath: '/tmp/log',
            sessionId: previous,
            mcpServers: {},
            messageQueue: queue,
            onModeChange: vi.fn(),
            mode: 'remote',
            startedBy: 'runner',
            startingMode: 'remote',
            hookSettingsPath: '/tmp/hooks.json'
        });
        queue.push('first', { permissionMode: 'default' }, 'first-id');

        claudeRemoteMock.mockImplementationOnce(async (opts) => {
            opts.onSessionFound(previous);
            expect((await opts.nextMessage())?.message).toBe('first');
            await opts.onReady();
            snapshots.length = 0;
            opts.onSessionReset(replacement);
            opts.onSessionFound(replacement);
            triggerSwitch(client as never);
        });

        try {
            const { claudeRemoteLauncher } = await import('./claudeRemoteLauncher');
            await claudeRemoteLauncher(session);
            expect(snapshots.some((snap) => snap.claudeSessionId === undefined)).toBe(false);
            expect(metadata.claudeSessionId).toBe(replacement);
            expect(metadata.claudeSessionIdHistory).toEqual([previous]);
            expect(session.getClaudeResumeSessionId()).toBe(replacement);
            expect(metadata.claudeAwaitingTranscript).toBe(true);
        } finally {
            session.stopKeepAlive();
        }
    });
});
