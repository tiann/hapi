import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildCliArgs } from '@/runner/run';
import { parseRemoteAgentCommandOptions } from '@/commands/agentCommandOptions';
import { Flavors } from '@hapi/protocol/modes';
import { DEFAULT_RPC_TIMEOUT_MS, RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { createLocalHistoryPublisher, type LocalHistoryPublisher } from './localHistory';
import type { Metadata } from '@/api/types';
import type { MessageQueue2 } from '@/utils/MessageQueue2';
import { OpenCodeHandoffRefusedError } from '@/api/rpc/types';
import type { OpencodeMode } from './types';

const mockOpencodeSession = vi.hoisted(() => ({
    setModel: vi.fn(),
    setPermissionMode: vi.fn(),
    setModelReasoningEffort: vi.fn(),
    pushKeepAlive: vi.fn(),
    thinking: false,
    stopKeepAlive: vi.fn(),
    kill: vi.fn(async () => {}),
    onThinkingChange: vi.fn(),
    localHistoryPublisher: null as LocalHistoryPublisher | null,
    // Mirrors AgentSessionBase's own `mode` field ('local' | 'remote',
    // flipped synchronously by onModeChange before either launcher
    // starts/finishes) — settable per test to simulate a session that
    // started in remote mode and is still initializing (ACP backend not
    // ready yet, so onCompactAvailabilityChange(true) hasn't fired), as
    // opposed to a genuinely local-mode session. This becomes
    // sessionWrapperRef.current in runOpencode.ts via the mocked
    // opencodeLoop's onSessionReady callback below.
    mode: 'local' as 'local' | 'remote'
}));

const harness = vi.hoisted(() => ({
    bootstrapArgs: [] as Array<Record<string, unknown>>,
    bootstrapExistingArgs: [] as Array<Record<string, unknown>>,
    opencodeLoopArgs: [] as Array<Record<string, unknown>>,
    opencodeLoopError: null as Error | null,
    lifecycleOptions: undefined as Record<string, unknown> | undefined,
    killLifecycle: undefined as Record<string, unknown> | undefined,
    triggerClear: false,
    triggerCleanupFailure: false,
    clearOpenCodeSession: vi.fn(async () => 'fresh-session'),
    reserveOpenCodeClearSession: vi.fn(async () => 'fresh-session'),
    confirmOpenCodeClearCleanup: vi.fn(async () => 'fresh-session'),
    abortOpenCodeClearSession: vi.fn(async () => 'source-session'),
    listSlashCommands: vi.fn(async (..._args: unknown[]) => [] as Array<unknown>),
    session: {
        sessionId: 'source-session',
        getMetadata: vi.fn(() => null as Metadata | null),
        onUserMessage: vi.fn(),
        onCancelQueuedMessage: vi.fn(),
        sendAgentMessage: vi.fn(),
        sendSessionEvent: vi.fn(),
        emitMessagesConsumed: vi.fn(),
        // Needed for createModeChangeHandler(session) (real, unmocked) to
        // run without throwing when a test invokes the real onModeChange
        // wrapper passed to opencodeLoop.
        updateAgentState: vi.fn(),
        rpcHandlerManager: {
            registerHandler: vi.fn()
        }
    }
}));

vi.mock('@/agent/sessionFactory', () => ({
    bootstrapSession: vi.fn(async (options: Record<string, unknown>) => {
        harness.bootstrapArgs.push(options);
        return {
            api: { clearOpenCodeSession: harness.clearOpenCodeSession, reserveOpenCodeClearSession: harness.reserveOpenCodeClearSession, confirmOpenCodeClearCleanup: harness.confirmOpenCodeClearCleanup, abortOpenCodeClearSession: harness.abortOpenCodeClearSession },
            session: harness.session,
            machineId: 'machine-1'
        };
    }),
    bootstrapExistingSession: vi.fn(async (options: Record<string, unknown>) => {
        harness.bootstrapExistingArgs.push(options);
        return {
            api: { clearOpenCodeSession: harness.clearOpenCodeSession, reserveOpenCodeClearSession: harness.reserveOpenCodeClearSession, confirmOpenCodeClearCleanup: harness.confirmOpenCodeClearCleanup, abortOpenCodeClearSession: harness.abortOpenCodeClearSession },
            session: harness.session,
            machineId: 'machine-1'
        };
    })
}));

vi.mock('./loop', () => ({
    opencodeLoop: vi.fn(async (options: Record<string, unknown>) => {
        harness.opencodeLoopArgs.push(options);
        // This mock represents a remote launcher that has reconciled an
        // operation-free session; pending-operation cases stay fenced.
        const gate = options.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        if (!harness.session.getMetadata()?.opencodeRewind) {
            const token = gate.takeInitialEntryFence();
            if (token) gate.releaseEntryFence(token);
        }
        if (harness.opencodeLoopError) {
            throw harness.opencodeLoopError;
        }
        const onSessionReady = options.onSessionReady as ((session: unknown) => void) | undefined;
        if (onSessionReady) {
            onSessionReady(mockOpencodeSession);
        }
        if (harness.triggerClear) {
            const onClearRequested = options.onClearRequested as (() => void) | undefined;
            await onClearRequested?.();
            const onClearCleanupComplete = options.onClearCleanupComplete as (() => Promise<void>) | undefined;
            await onClearCleanupComplete?.();
        }
        if (harness.triggerCleanupFailure) {
            await (options.onClearRequested as (() => Promise<void>))();
            await (options.onClearCleanupFailed as (() => Promise<void>))();
            throw new Error('disconnect failed');
        }
    })
}));

vi.mock('@/claude/registerKillSessionHandler', () => ({
    registerKillSessionHandler: vi.fn((_manager: unknown, lifecycle: Record<string, unknown>) => { harness.killLifecycle = lifecycle; })
}));

const lifecycleMock = vi.hoisted(() => ({
    registerProcessHandlers: vi.fn(),
    cleanup: vi.fn(async () => {}),
    cleanupConfirmed: vi.fn(async () => {}),
    cleanupAndExit: vi.fn(async () => {}),
    markCrash: vi.fn(),
    setExitCode: vi.fn(),
    setArchiveReason: vi.fn(),
    setSessionEndReason: vi.fn(),
    hasExplicitSessionEndReason: vi.fn(() => false)
}));

vi.mock('@/agent/runnerLifecycle', () => ({
    createModeChangeHandler: vi.fn(() => vi.fn()),
    createRunnerLifecycle: vi.fn((options: Record<string, unknown>) => { harness.lifecycleOptions = options; return lifecycleMock; }),
    setControlledByUser: vi.fn()
}));

vi.mock('./utils/startOpencodeHookServer', () => ({
    startOpencodeHookServer: vi.fn(async () => ({
        port: 4242,
        stop: vi.fn()
    }))
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        warn: vi.fn()
    }
}));

vi.mock('@/utils/attachmentFormatter', () => ({
    formatMessageWithAttachments: vi.fn((text: string) => text)
}));

vi.mock('@/modules/common/slashCommands', () => ({
    listSlashCommands: (agent: string, projectDir?: string) => harness.listSlashCommands(agent, projectDir)
}));

import { runOpencode } from './runOpencode';
import { createRunnerLifecycle } from '@/agent/runnerLifecycle';
import { configuration } from '@/configuration';
import { hashObject } from '@/utils/deterministicJson';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

describe('runOpencode set-session-config handler', () => {
    beforeEach(() => {
        harness.bootstrapArgs.length = 0;
        harness.bootstrapExistingArgs.length = 0;
        harness.opencodeLoopArgs.length = 0;
        harness.opencodeLoopError = null;
        harness.lifecycleOptions = undefined;
        harness.killLifecycle = undefined;
        mockOpencodeSession.localHistoryPublisher = null;
        mockOpencodeSession.kill.mockClear();
        harness.triggerClear = false;
        harness.triggerCleanupFailure = false;
        harness.clearOpenCodeSession.mockReset();
        harness.clearOpenCodeSession.mockResolvedValue('fresh-session');
        harness.reserveOpenCodeClearSession.mockReset();
        harness.reserveOpenCodeClearSession.mockResolvedValue('fresh-session');
        harness.abortOpenCodeClearSession.mockReset();
        harness.abortOpenCodeClearSession.mockResolvedValue('source-session');
        mockOpencodeSession.setModel.mockReset();
        mockOpencodeSession.setPermissionMode.mockReset();
        mockOpencodeSession.setModelReasoningEffort.mockReset();
        mockOpencodeSession.pushKeepAlive.mockReset();
        mockOpencodeSession.onThinkingChange.mockReset();
        mockOpencodeSession.mode = 'local';
        harness.session.onUserMessage.mockReset();
        harness.session.onCancelQueuedMessage.mockReset();
        harness.session.sendAgentMessage.mockReset();
        harness.session.sendSessionEvent.mockReset();
        harness.session.emitMessagesConsumed.mockReset();
        harness.session.updateAgentState.mockReset();
        harness.session.getMetadata.mockReset();
        harness.session.getMetadata.mockReturnValue(null);
        harness.session.rpcHandlerManager.registerHandler.mockReset();
        harness.listSlashCommands.mockReset();
        harness.listSlashCommands.mockResolvedValue([]);
        lifecycleMock.registerProcessHandlers.mockClear();
        lifecycleMock.cleanup.mockClear();
        lifecycleMock.cleanupConfirmed.mockReset();
        lifecycleMock.cleanupConfirmed.mockResolvedValue(undefined);
        lifecycleMock.cleanupAndExit.mockClear();
        lifecycleMock.markCrash.mockClear();
        lifecycleMock.setExitCode.mockClear();
        lifecycleMock.setArchiveReason.mockClear();
        lifecycleMock.setSessionEndReason.mockClear();
    });

    function getConfigHandler(): (payload: unknown) => Promise<unknown> {
        const registerCalls = harness.session.rpcHandlerManager.registerHandler.mock.calls;
        const configHandler = registerCalls.find(
            (call: unknown[]) => call[0] === 'set-session-config'
        );
        expect(configHandler).toBeDefined();
        return configHandler![1] as (payload: unknown) => Promise<unknown>;
    }

    it('publishes model configuration within synchronous runtime admission, without a late onAfterApply mutation', async () => {
        await runOpencode({ startingMode: 'remote' });
        const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        mockOpencodeSession.setModel.mockClear();
        const pending = getConfigHandler()({ model: 'admitted-model' });
        expect(mockOpencodeSession.setModel).toHaveBeenCalledWith('admitted-model');
        gate.reserve();
        const calls = mockOpencodeSession.setModel.mock.calls.length;
        await pending;
        expect(mockOpencodeSession.setModel).toHaveBeenCalledTimes(calls);
        gate.release();
    });

    it.each(['reserved', 'prepared', 'unknown', 'committed'] as const)('blocks preparation/config/handoff before replaying a %s rewind operation', async (phase) => {
        harness.session.getMetadata.mockReturnValue({ path: '/fixture', host: 'fixture', opencodeRewind: {
            operationId: 'op', nativeSessionId: 'native', nativeMessageId: 'target', workerId: 'old-worker', requestedLocalId: 'local',
            cutoffSeq: 1, sourceEpoch: 0, sourceMaxSeq: 1, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase
        } });
        await runOpencode({ startingMode: 'remote' });
        const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        expect(gate.isBlocked()).toBe(true);
        await expect(getConfigHandler()({ model: 'must-not-apply' })).rejects.toThrow('reconciliation');
        const handoff = harness.session.rpcHandlerManager.registerHandler.mock.calls.find(call => call[0] === RPC_METHODS.HandoffLocal)![1] as () => unknown;
        expect(() => handoff()).toThrow('reconciliation');
        expect(mockOpencodeSession.setModel).not.toHaveBeenCalledWith('must-not-apply');
    });

    it.each([
        { slow: false, rpc: false },
        { slow: true, rpc: false },
        { slow: true, rpc: true }
    ])('drains queued local publications before production shutdown closes the client (%j)', async ({ slow, rpc }) => {
        if (slow) vi.useFakeTimers();
        let release!: () => void;
        const guard = new Promise<void>((resolve) => { release = resolve; });
        let metadata: Metadata = { path: '/tmp/project', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'native', messageIds: [], userMessageIds: [], localMessageIds: [] } };
        const changes: Array<(value: Metadata) => Metadata> = [];
        const order: string[] = [];
        let guards = 0;
        const client = {
            updateMetadata(handler: (value: Metadata) => Metadata) { changes.push(handler); },
            materialize: async () => true,
            flushMetadata: vi.fn(async () => {
                if (++guards === 1) await guard;
                if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 2000));
                for (const handler of changes.splice(0)) metadata = handler(metadata);
                return true;
            }),
            flush: async (options?: { timeoutMs?: number }) => {
                await guard;
                if (slow) await new Promise<void>((resolve) => setTimeout(resolve, 1000));
                for (const handler of changes.splice(0)) metadata = handler(metadata);
                order.push(options ? 'archive-flush' : 'content-flush');
                return true;
            },
            sendSessionDeath() { order.push('death'); },
            close() { order.push('close'); }
        };
        const publisher = createLocalHistoryPublisher(client, vi.fn());
        mockOpencodeSession.localHistoryPublisher = publisher;
        await runOpencode({ workingDirectory: '/tmp/project' });
        const hook = harness.lifecycleOptions?.onBeforeClose as () => Promise<void> | void;
        expect(hook).toBeTypeOf('function');
        const { createRunnerLifecycle } = await vi.importActual<typeof import('@/agent/runnerLifecycle')>('@/agent/runnerLifecycle');
        const lifecycle = createRunnerLifecycle({ session: client as never, logTag: 'shutdown-test', onBeforeClose: hook });
        publisher.publish('native', 'msg_a', () => { order.push('send-a'); });
        publisher.publish('native', 'msg_b', () => { order.push('send-b'); });
        await vi.waitFor(() => expect(client.flushMetadata).toHaveBeenCalledTimes(1));
        let acknowledged = false;
        const { registerKillSessionHandler } = await vi.importActual<typeof import('@/claude/registerKillSessionHandler')>('@/claude/registerKillSessionHandler');
        let kill!: () => Promise<unknown>;
        expect(harness.killLifecycle?.machineId).toBe('machine-1');
        registerKillSessionHandler({ registerHandler: (method: string, handler: typeof kill) => {
            if (method === RPC_METHODS.KillSession) kill = handler;
        } } as never, {
            ...harness.killLifecycle,
            cleanupAndExit: () => lifecycle.cleanup()
        });
        const shutdown = rpc ? kill().then(async () => {
            acknowledged = true;
            // Hub archive follows the KillSession ACK with StopSession. The
            // runner allows only two seconds before force-killing the child.
            await new Promise<void>((resolve) => setTimeout(resolve, 2000));
            expect(order).toContain('send-b');
            return lifecycle.cleanup();
        }) : lifecycle.cleanup();
        void shutdown.catch(() => {});
        try {
            await Promise.resolve();
            expect(order).not.toContain('close');
            if (rpc) {
                await vi.advanceTimersByTimeAsync(2000);
                expect(acknowledged).toBe(false);
            }
            release();
            if (slow) await vi.advanceTimersByTimeAsync(12000);
            await shutdown;
            expect(order).toContain('send-a');
            expect(order).toContain('send-b');
            expect(order.indexOf('send-b')).toBeLessThan(order.indexOf('death'));
            expect(order.indexOf('send-b')).toBeLessThan(order.indexOf('close'));
        } finally {
            release();
            if (slow) await vi.runAllTimersAsync();
            await shutdown;
            publisher.stop();
            if (slow) vi.useRealTimers();
        }
    });

    it('routes reservedSessionId from buildCliArgs into bootstrapSession (adopt, not reopen)', async () => {
        const runnerArgs = buildCliArgs('opencode', {
            directory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        });
        const parsed = parseRemoteAgentCommandOptions(runnerArgs.slice(1), Flavors.opencode.permissionModes);

        expect(parsed.reservedSessionId).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
        expect(parsed.existingSessionId).toBeUndefined();

        await runOpencode({ ...parsed, workingDirectory: '/tmp/project' });

        expect(harness.bootstrapExistingArgs).toEqual([]);
        expect(harness.bootstrapArgs).toEqual([expect.objectContaining({
            flavor: 'opencode',
            startedBy: 'runner',
            workingDirectory: '/tmp/project',
            reservedSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
        })]);
    });

    it('routes --existing-session-id reopen into bootstrapExistingSession', async () => {
        const runnerArgs = buildCliArgs('opencode', {
            directory: '/tmp/project',
            existingSessionId: 'live-hub-row'
        });
        const parsed = parseRemoteAgentCommandOptions(runnerArgs.slice(1), Flavors.opencode.permissionModes);

        await runOpencode({ ...parsed, workingDirectory: '/tmp/project' });

        expect(harness.bootstrapArgs).toEqual([]);
        expect(harness.bootstrapExistingArgs).toEqual([{
            sessionId: 'live-hub-row',
            flavor: 'opencode',
            metadataOverrides: { capabilities: { terminal: true, openCodeHandoffAdmission: true } },
            startedBy: 'runner',
            workingDirectory: '/tmp/project'
        }]);
    });

    it('rejects plan mode for local OpenCode startup', async () => {
        await expect(runOpencode({ permissionMode: 'plan' })).rejects.toThrow(
            'OpenCode plan mode is only supported in remote mode'
        );
        expect(harness.opencodeLoopArgs).toEqual([]);
    });

    it('allows plan mode for remote OpenCode startup', async () => {
        await runOpencode({ permissionMode: 'plan', startingMode: 'remote' });

        expect(harness.opencodeLoopArgs[0]?.permissionMode).toBe('plan');
        expect(harness.opencodeLoopArgs[0]?.startingMode).toBe('remote');
    });

    it('applies model change via set-session-config RPC', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ model: 'ollama/exaone:4.5-33b-q8' }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;
        expect(applied.model).toBe('ollama/exaone:4.5-33b-q8');
    });

    it('pushes a keepAlive immediately after a config change so the hub UI reflects it', async () => {
        await runOpencode({});

        // Reset to ignore pushKeepAlive fired from initial onSessionReady setup
        mockOpencodeSession.pushKeepAlive.mockClear();

        const handler = getConfigHandler();
        await handler({ model: 'ollama/exaone:4.5-33b-q8' });

        expect(mockOpencodeSession.pushKeepAlive).toHaveBeenCalledTimes(1);
    });

    it('stores the chosen model on the session for keepalive runtime metadata', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        await handler({ model: 'mlx/qwen3:0.6b' });

        expect(mockOpencodeSession.setModel).toHaveBeenLastCalledWith('mlx/qwen3:0.6b');
    });

    it('accepts null model (Default) and forwards null to the session', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ model: null }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;

        expect(applied.model).toBeNull();
        expect(mockOpencodeSession.setModel).toHaveBeenLastCalledWith(null);
    });

    it('rejects non-string, non-null model values', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        await expect(handler({ model: 123 })).rejects.toThrow();
        await expect(handler({ model: '' })).rejects.toThrow();
        await expect(handler({ model: '   ' })).rejects.toThrow();
    });

    it('only includes changed fields in applied response', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ permissionMode: 'default' }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;
        expect(applied.permissionMode).toBe('default');
        expect(applied).not.toHaveProperty('model');
    });

    it('still applies permissionMode-only payloads (no model field)', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ permissionMode: 'yolo' }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;
        expect(applied.permissionMode).toBe('yolo');
    });

    it('accepts plan mode via set-session-config RPC', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ permissionMode: 'plan' }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;

        expect(applied.permissionMode).toBe('plan');
        expect(mockOpencodeSession.setPermissionMode).toHaveBeenLastCalledWith('plan');
    });



    it('accepts model reasoning effort via set-session-config RPC', async () => {
        await runOpencode({});

        const handler = getConfigHandler();
        const result = await handler({ modelReasoningEffort: 'high' }) as Record<string, unknown>;
        const applied = result.applied as Record<string, unknown>;

        expect(applied.modelReasoningEffort).toBe('high');
        expect(mockOpencodeSession.setModelReasoningEffort).toHaveBeenLastCalledWith('high');
    });

    it('passes initial model from opts through to the loop', async () => {
        await runOpencode({ model: 'ollama/exaone:4.5-33b-q8' });

        expect(harness.opencodeLoopArgs[0]?.model).toBe('ollama/exaone:4.5-33b-q8');
    });

    it('opts in to clearQueuedThinkingGrace when acking a handled slash command', async () => {
        await runOpencode({});

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        expect(userMessageHandler).toBeDefined();

        userMessageHandler!({ content: { text: '/status' } }, 'local-status');
        // Drain microtasks so the chain runs and acks the slash command.
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(harness.session.emitMessagesConsumed).toHaveBeenCalledWith(
            ['local-status'],
            { clearQueuedThinkingGrace: true }
        );
        // The slash reply should still have gone out as a separate message.
        expect(harness.session.sendAgentMessage).toHaveBeenCalled();
    });

    it('latches an accepted local handoff before a later ACP loss', async () => {
        await runOpencode({ startingMode: 'remote' });
        const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const handler = harness.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === RPC_METHODS.HandoffLocal)![1];
        gate.setRecoveryPending(true);
        expect(() => handler({})).toThrow('OpenCode is recovering');
        gate.setRecoveryPending(false);
        expect(handler({})).toEqual({ ok: true });
        expect(() => gate.assertHandoffAllowed()).toThrow('session is ending');
    });

    it.each(['loss before commit', 'loss after commit', 'timeout'] as const)('holds Clear admission across %s', async order => {
        await runOpencode({ startingMode: 'remote' });
        vi.useFakeTimers();
        try {
            const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
            const handler = harness.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === RPC_METHODS.CheckOpenCodeHandoff)![1];
            const send = (action: string, reservationId = 'one') => handler({ action, reservationId });
            send('prepare-clear');
            let competingError: unknown;
            try {
                send('prepare-clear', 'competing');
            } catch (error) {
                competingError = error;
            }
            expect(competingError).toBeInstanceOf(Error);
            expect(competingError).not.toBeInstanceOf(OpenCodeHandoffRefusedError);
            if (order === 'loss after commit') send('commit-clear');
            gate.setRecoveryPending(true);
            let resumed = false;
            const waiting = gate.waitForHandoff(new AbortController().signal).then(() => { resumed = true; });
            await Promise.resolve();
            expect(resumed).toBe(false);
            send('cancel-clear', 'stale');
            if (order === 'timeout') {
                await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 1);
                expect(() => send('commit-clear')).toThrow();
            } else if (order === 'loss before commit') {
                expect(() => send('commit-clear')).toThrow('OpenCode is recovering');
                send('cancel-clear');
            } else {
                send('finish-clear');
            }
            await waiting;
            expect(resumed).toBe(true);
        } finally { vi.useRealTimers(); }
    });

    it('refuses local handoff after finish-clear until the cleared source exits, and still expires an unsettled lease', async () => {
        await runOpencode({ startingMode: 'remote' });
        vi.useFakeTimers();
        try {
            const handler = (name: string) => harness.session.rpcHandlerManager.registerHandler.mock.calls.find(([method]) => method === name)![1];
            const admission = handler(RPC_METHODS.CheckOpenCodeHandoff);
            const handoff = handler(RPC_METHODS.HandoffLocal);
            const send = (action: string, reservationId: string) => admission({ action, reservationId });

            // Unsettled: a committed lease whose settlement is lost still expires.
            send('prepare-clear', 'lost');
            send('commit-clear', 'lost');
            expect(() => handoff({})).toThrow('OpenCode Clear is in progress.');
            await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 1);
            expect(() => admission({})).not.toThrow();

            // Settled: the Hub persisted the replacement and sent finish-clear
            // before its reserve response. The source must stay fenced.
            send('prepare-clear', 'persisted');
            send('commit-clear', 'persisted');
            send('finish-clear', 'persisted');
            expect(() => handoff({})).toThrow(OpenCodeHandoffRefusedError);
            await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 1);
            expect(() => handoff({})).toThrow('OpenCode Clear is in progress.');
            expect(() => admission({})).toThrow('OpenCode Clear is in progress.');
        } finally {
            vi.useRealTimers();
        }
    });

    it('returns an untagged retryable error when a reconnected Clear retry arrives before the previous prepared lease expires', async () => {
        await runOpencode({ startingMode: 'remote' });
        vi.useFakeTimers();
        try {
            const handler = harness.session.rpcHandlerManager.registerHandler.mock.calls.find(([name]) => name === RPC_METHODS.CheckOpenCodeHandoff)![1];
            const { RpcHandlerManager } = await import('@/api/rpc/RpcHandlerManager');
            const rpc = new RpcHandlerManager({ scopePrefix: 'source-session' });
            rpc.registerHandler(RPC_METHODS.CheckOpenCodeHandoff, handler);
            const call = async (action: string, reservationId: string) => JSON.parse(await rpc.handleRequest({
                method: `source-session:${RPC_METHODS.CheckOpenCodeHandoff}`,
                params: JSON.stringify({ action, reservationId })
            })) as { allowed?: boolean; error?: string; code?: string };

            // First attempt prepares, then disconnects before commit or cancel arrives.
            expect(await call('prepare-clear', 'before-disconnect')).toEqual({ allowed: true });
            // Retry after reconnect gets a new reservation ID while the first lease is still unsettled.
            const competing = await call('prepare-clear', 'after-reconnect');
            expect(competing).toEqual({ error: 'Another OpenCode Clear reservation is pending.' });
            expect(competing.code).toBeUndefined();
            // Once the old lease expires, the retry with the new reservation ID succeeds.
            await vi.advanceTimersByTimeAsync(DEFAULT_RPC_TIMEOUT_MS + 1);
            expect(await call('prepare-clear', 'after-reconnect')).toEqual({ allowed: true });
            expect(await call('commit-clear', 'after-reconnect')).toEqual({ allowed: true });
            expect(await call('finish-clear', 'after-reconnect')).toEqual({ allowed: true });
        } finally {
            vi.useRealTimers();
        }
    });

    it('refuses Clear before input demand can wake a parked session', async () => {
        await runOpencode({ startingMode: 'remote', startedBy: 'runner' });
        const { runtimeGate, messageQueue } = harness.opencodeLoopArgs[0]!;
        const gate = runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const queue = messageQueue as MessageQueue2<OpencodeMode>;
        gate.setRecoveryPending(true);
        gate.acquireEntryFence();
        harness.session.onUserMessage.mock.calls[0]![0]({ content: { text: '/clear' } }, 'clear');
        expect(queue.hasInputDemand()).toBe(false);
        expect(harness.session.emitMessagesConsumed).toHaveBeenCalledWith(['clear'], { clearQueuedThinkingGrace: true });
        expect(harness.session.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('OpenCode is recovering') }));
    });

    it('invokes lifecycle cleanup once when two KillSession requests race the loop exit', async () => {
        const { opencodeLoop } = await import('./loop');
        let ready!: () => void;
        const started = new Promise<void>(resolve => { ready = resolve; });
        vi.mocked(opencodeLoop).mockImplementationOnce(async options => {
            ready();
            await new Promise<void>(resolve => options.runtimeGate!.sessionExit.addEventListener('abort', () => resolve(), { once: true }));
        });
        const running = runOpencode({ startingMode: 'remote' });
        await started;
        const { registerKillSessionHandler } = await vi.importActual<typeof import('@/claude/registerKillSessionHandler')>('@/claude/registerKillSessionHandler');
        let kill!: () => Promise<unknown>;
        registerKillSessionHandler({ registerHandler: (method: string, handler: typeof kill) => {
            if (method === RPC_METHODS.KillSession) kill = handler;
        } } as never, harness.killLifecycle as never);
        await Promise.all([kill(), kill(), running]);
        expect(lifecycleMock.cleanupAndExit).toHaveBeenCalledTimes(1);
    });

    it.each(['before', 'after'] as const)('wakes a stopped replacement on input arriving %s it parks', async order => {
        await runOpencode({ startingMode: 'remote' });
        const { runtimeGate, messageQueue } = harness.opencodeLoopArgs[0]!;
        const gate = runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const queue = messageQueue as MessageQueue2<OpencodeMode>;
        const userMessage = harness.session.onUserMessage.mock.calls[0]![0];
        const ack = vi.fn();
        queue.onBatchConsumed = ack;

        // Stop during session/load hands the unfinished startup fence to its successor.
        gate.handoffEntryFence(gate.acquireEntryFence());
        const send = () => userMessage({ content: { text: 'next turn' } }, 'next');
        if (order === 'before') send();
        const parked = new AbortController();
        const demand = queue.waitForInputDemand(parked.signal);
        if (order === 'after') send();
        await Promise.resolve();
        expect(gate.isBlocked()).toBe(true);
        expect(queue.size()).toBe(0);
        const wake = vi.fn();
        void demand.then(wake);
        try {
            await vi.waitFor(() => expect(wake).toHaveBeenCalledExactlyOnceWith(true));
            expect(ack).not.toHaveBeenCalled();
            const inherited = gate.takeInitialEntryFence();
            expect(inherited).toBeDefined();
            gate.releaseEntryFence(inherited!);
            const batch = await queue.waitForMessagesAndGetAsString();
            expect(batch?.items.map(item => item.localId)).toEqual(['next']);
            expect(ack).toHaveBeenCalledExactlyOnceWith(['next']);
            expect(queue.size()).toBe(0);
        } finally {
            parked.abort();
            queue.close();
        }
    });

    it('delivers a prompt whose chain admission races a re-block and closes its preparing window', async () => {
        await runOpencode({});

        const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as MessageQueue2<OpencodeMode>;
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        expect(userMessageHandler).toBeDefined();
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as
            ((localId: string) => boolean | 'in-flight' | 'indeterminate' | 'consumed') | undefined;
        expect(cancelHandler).toBeDefined();

        // Arrival while the gate is blocked: admission must wait inside the
        // serialized chain, not throw outside the handler's try/finally.
        gate.block();
        let waits = 0;
        const realWait = gate.waitUntilOpen.bind(gate);
        const waitSpy = vi.spyOn(gate, 'waitUntilOpen').mockImplementation(async (signal?: AbortSignal) => {
            waits++;
            await realWait(signal);
            // Deterministic re-block in the microtask window between the open
            // notification and the admission retry.
            if (waits === 1) gate.block();
        });
        try {
            userMessageHandler!({ content: { text: 'race prompt' } }, 'race-prompt');
            gate.release();
            // The re-check loop must wait again instead of failing admission.
            await vi.waitFor(() => expect(waits).toBe(2));
            gate.release();
            await vi.waitFor(() => expect(messageQueue.queue.some(item => item.localId === 'race-prompt')).toBe(true));
            // The delivered prompt is cancellable through the queue...
            expect(cancelHandler!('race-prompt')).toBe(true);
            expect(messageQueue.queue.some(item => item.localId === 'race-prompt')).toBe(false);
            // ...and its preparing window is closed: a second cancel falls
            // through to the best-effort "not found" answer instead of the
            // leaked pre-enqueue mark.
            expect(cancelHandler!('race-prompt')).toBe(false);
        } finally {
            waitSpy.mockRestore();
        }
    });

    describe('direct local resume with a terminal rewind tombstone', () => {
        const tombstone = (phase: 'committed' | 'rejected') => ({
            operationId: 'resume-op', nativeSessionId: 'native-1', workerId: 'worker',
            requestedLocalId: 'local-1', nativeMessageId: 'u1', cutoffSeq: 1, sourceEpoch: 0, sourceMaxSeq: 1,
            reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), workerPid: 4242,
            workerStartMarker: 'fixed-marker', phase
        });

        it('reconciles a terminal rewind without an unconsumed journal so enterLocalRuntime admits the launch', async () => {
            harness.session.getMetadata.mockReturnValue({ opencodeRewind: tombstone('committed') } as never);
            await runOpencode({ startingMode: 'local' });

            const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
            const operation = harness.session.getMetadata()!.opencodeRewind;
            expect(gate.isBlocked()).toBe(false);
            expect(() => gate.enterLocalRuntime(operation)).not.toThrow();
        });

        it('reconciles a rejected rewind whose journal is finalized so enterLocalRuntime admits the launch', async () => {
            const operation = tombstone('rejected');
            const journalDir = join(configuration.happyHomeDir, 'opencode-rewind', hashObject('source-session'));
            mkdirSync(journalDir, { recursive: true });
            const backupPath = join(journalDir, 'resume-backup.json');
            writeFileSync(backupPath, JSON.stringify({ info: { id: operation.nativeSessionId }, messages: [] }));
            writeFileSync(join(journalDir, 'intent.json'), JSON.stringify({
                operation, phase: 'finalized', backupPath, source: [], prefix: [],
                sourceHash: hashObject([]), prefixHash: hashObject([]), pendingRequest: false, ownerWorkerId: 'previous-worker'
            }));
            harness.session.getMetadata.mockReturnValue({ opencodeRewind: operation } as never);
            await runOpencode({ startingMode: 'local' });

            const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
            expect(gate.isBlocked()).toBe(false);
            expect(() => gate.enterLocalRuntime(operation)).not.toThrow();
        });

        it('still defers to remote reconciliation when the terminal rewind has an unconsumed journal', async () => {
            const operation = tombstone('committed');
            const journalDir = join(configuration.happyHomeDir, 'opencode-rewind', hashObject('source-session'));
            mkdirSync(journalDir, { recursive: true });
            const backupPath = join(journalDir, 'resume-backup.json');
            writeFileSync(backupPath, JSON.stringify({ info: { id: operation.nativeSessionId }, messages: [] }));
            writeFileSync(join(journalDir, 'intent.json'), JSON.stringify({
                operation, phase: 'prepared', backupPath, source: [], prefix: [],
                sourceHash: hashObject([]), prefixHash: hashObject([]), pendingRequest: false, ownerWorkerId: 'previous-worker'
            }));
            harness.session.getMetadata.mockReturnValue({ opencodeRewind: operation } as never);
            await runOpencode({ startingMode: 'local' });

            const gate = harness.opencodeLoopArgs[0]!.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
            expect(() => gate.enterLocalRuntime(operation)).toThrow(/reconciliation before local launch/);
        });
    });

    it('queues a /compact request (isolated, with operation:"compact") once compact becomes available', async () => {
        await runOpencode({});

        const onCompactAvailabilityChange = harness.opencodeLoopArgs[0]?.onCompactAvailabilityChange as
            ((available: boolean) => void) | undefined;
        expect(onCompactAvailabilityChange).toBeDefined();
        onCompactAvailabilityChange!(true);

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ message: string; mode: { operation?: string }; localId?: string; isolate?: boolean }> };

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        expect(userMessageHandler).toBeDefined();

        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact');
        // Drain microtasks across the async chain: listSlashCommands -> slash
        // resolve -> messageQueue.pushIsolated(...).
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        // No manual emitMessagesConsumed call here (unlike the synchronous
        // 'handled' branch) — the ack now happens automatically at dequeue
        // time via MessageQueue2's onBatchConsumed (wired in
        // AgentSessionBase's constructor onto session.queue, same as any
        // regular prompt), not synchronously when queuing. A manual call
        // right here used to exist and fire immediately regardless of FIFO
        // position — that's what let the hub mark a still-queued /compact
        // "invoked" before it was actually dequeued, breaking cancellation
        // of it while queued (see the comment on this branch in
        // runOpencode.ts and opencodeRemoteLauncher.test.ts's "cancelling a
        // /compact operation while it is still queued behind another
        // prompt" test for the fix this enables).
        expect(harness.session.emitMessagesConsumed).not.toHaveBeenCalled();
        // The actual REST call, "Compaction started/completed" status events,
        // and Reasoning-block summary now all happen inside
        // opencodeRemoteLauncher.ts's dequeue loop once this item reaches the
        // front of the queue (covered by opencodeRemoteLauncher.test.ts) —
        // runOpencode.ts's job for a supported /compact is only to queue it
        // in its correct FIFO position, never to run it directly.
        expect(messageQueue.queue).toEqual([
            {
                message: '',
                mode: expect.objectContaining({ operation: 'compact' }),
                modeHash: expect.any(String),
                localId: 'local-compact',
                isolate: true
            }
        ]);
        expect(harness.session.sendSessionEvent).not.toHaveBeenCalled();
        expect(harness.session.sendAgentMessage).not.toHaveBeenCalled();
    });

    it('queues runner-backed /clear as its own FIFO operation without acknowledging it early', async () => {
        await runOpencode({ startedBy: 'runner' });

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ message: string; mode: { operation?: string }; localId?: string; isolate?: boolean }> };
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;

        userMessageHandler!({ content: { text: '/clear' } }, 'local-clear');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(messageQueue.queue).toEqual([
            {
                message: '',
                mode: expect.objectContaining({ operation: 'clear' }),
                modeHash: expect.any(String),
                localId: 'local-clear',
                isolate: true
            }
        ]);
        expect(harness.session.emitMessagesConsumed).not.toHaveBeenCalled();
    });

    it('leaves a prompt uninvoked when it arrives during the clear latch so scheduled rows can transfer', async () => {
        let resolveCommands: ((commands: Array<unknown>) => void) | undefined;
        harness.listSlashCommands.mockImplementationOnce(() => new Promise((resolve) => {
            resolveCommands = resolve;
        }));
        await runOpencode({ startedBy: 'runner' });

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ mode: { operation?: string }; localId?: string }> };
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void);

        userMessageHandler({ content: { text: '/clear' } }, 'first-clear');
        userMessageHandler({ content: { text: 'must not reach the source session' } }, 'follow-up');
        userMessageHandler({ content: { text: 'redelivered scheduled prompt' } }, 'follow-up');
        await Promise.resolve();
        resolveCommands?.([]);
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(messageQueue.queue).toEqual([expect.objectContaining({
            mode: expect.objectContaining({ operation: 'clear' }),
            localId: 'first-clear'
        })]);
        expect(harness.session.emitMessagesConsumed).not.toHaveBeenCalledWith(
            ['follow-up'],
            expect.anything()
        );
        expect(harness.session.sendAgentMessage).not.toHaveBeenCalled();
    });

    it('delegates native v2 cancellation before generic queue removal and clears the delegate on teardown', async () => {
        await runOpencode({ startedBy: 'runner' });
        const bind = harness.opencodeLoopArgs[0].onSteerCancelHandlerChange as
            (handler: import('./utils/opencodeV2Steer').OpencodeSteerCancelHandler | null) => void;
        const cancel = harness.session.onCancelQueuedMessage.mock.calls[0][0] as
            (id: string) => boolean | Promise<unknown>;
        const native = vi.fn((id: string) => id === 'native' ? Promise.resolve('in-flight' as const) : undefined);
        bind(native);
        await expect(cancel('native')).resolves.toBe('in-flight');
        expect(native).toHaveBeenCalledWith('native');
        bind(null);
        expect(cancel('missing')).toBe(false);
    });

    it('never answers in-flight after non-deferred dequeue so /compact ack-race cancellation still records localId', async () => {
        await runOpencode({ startedBy: 'runner' });
        const { messageQueue, isLocalIdCancelled } = harness.opencodeLoopArgs[0] as {
            messageQueue: MessageQueue2<unknown>;
            isLocalIdCancelled: (localId: string) => boolean;
        };
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as
            ((localId: string) => boolean | string);

        messageQueue.push('/compact', {}, 'local-compact');
        const batch = await messageQueue.waitForMessagesAndGetAsString();
        expect(batch?.items.map((item) => item.localId)).toEqual(['local-compact']);

        expect(cancelHandler('local-compact')).toBe(false);
        expect(isLocalIdCancelled('local-compact')).toBe(true);
    });

    it.each([true, false])('returns held input to the source FIFO when the Hub refuses Clear (recovering=%s)', async recovering => {
        await runOpencode({ startedBy: 'runner' });
        const options = harness.opencodeLoopArgs[0]!;
        const queue = options.messageQueue as MessageQueue2<OpencodeMode>;
        const gate = options.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const submit = harness.session.onUserMessage.mock.calls[0]![0];
        submit({ content: { text: '/clear' } }, 'clear');
        submit({ content: { text: '/plan' } }, 'plan');
        submit({ content: { text: 'held' } }, 'held');
        await vi.waitFor(() => expect(harness.listSlashCommands).toHaveBeenCalled());
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(queue.queue.map(row => row.localId)).toEqual(['clear']);
        if (recovering) {
            gate.setRecoveryPending(true);
            gate.setRecoveryPending(false);
        } else {
            harness.reserveOpenCodeClearSession.mockRejectedValueOnce(new OpenCodeHandoffRefusedError('Clear admission refused'));
        }
        expect(await (options.onClearRequested as () => Promise<unknown>)()).toBe(false);
        if (recovering) {
            expect(harness.reserveOpenCodeClearSession).not.toHaveBeenCalled();
            expect(harness.session.sendSessionEvent).toHaveBeenCalledWith({
                type: 'message',
                message: 'OpenCode is recovering. If you pressed Stop, send a message to resume, then try again.'
            });
        }
        submit({ content: { text: 'later' } }, 'later');
        await vi.waitFor(() => expect(queue.queue.map(row => row.localId)).toEqual(['clear', 'held', 'later']));
        expect(harness.session.emitMessagesConsumed).toHaveBeenCalledWith(['plan'], { clearQueuedThinkingGrace: true });
        expect(queue.queue.filter(row => row.localId !== 'clear').map(row => row.mode.permissionMode)).toEqual(['plan', 'plan']);
    });

    it('delivers input held behind a refused Clear in arrival order, before a newer prompt', async () => {
        await runOpencode({ startedBy: 'runner' });
        const options = harness.opencodeLoopArgs[0]!;
        const queue = options.messageQueue as MessageQueue2<OpencodeMode>;
        const submit = harness.session.onUserMessage.mock.calls[0]![0];
        submit({ content: { text: '/clear' } }, 'clear');
        submit({ content: { text: 'older' } }, 'older');
        submit({ content: { text: 'newer' } }, 'newer');
        await vi.waitFor(() => expect(queue.queue.map(row => row.localId)).toEqual(['clear']));
        harness.reserveOpenCodeClearSession.mockRejectedValueOnce(new OpenCodeHandoffRefusedError('Clear admission refused'));
        expect(await (options.onClearRequested as () => Promise<unknown>)()).toBe(false);
        // The held rows resume in place: older stays ahead of the newer arrival.
        await vi.waitFor(() => expect(queue.queue.map(row => row.localId)).toEqual(['clear', 'older', 'newer']));
    });

    it('keeps held input ahead of a newer arrival parked on an entry fence when Clear is refused', async () => {
        await runOpencode({ startedBy: 'runner' });
        const options = harness.opencodeLoopArgs[0]!;
        const queue = options.messageQueue as MessageQueue2<OpencodeMode>;
        const gate = options.runtimeGate as import('./rewind').OpenCodeRuntimeGate;
        const submit = harness.session.onUserMessage.mock.calls[0]![0];
        submit({ content: { text: '/clear' } }, 'clear');
        submit({ content: { text: 'held' } }, 'held');
        await vi.waitFor(() => expect(queue.queue.map(row => row.localId)).toEqual(['clear']));
        const fence = gate.acquireEntryFence();
        submit({ content: { text: 'parked-newer' } }, 'parked-newer');
        await new Promise<void>(resolve => setImmediate(resolve));
        harness.reserveOpenCodeClearSession.mockRejectedValueOnce(new OpenCodeHandoffRefusedError('Clear admission refused'));
        expect(await (options.onClearRequested as () => Promise<unknown>)()).toBe(false);
        gate.releaseEntryFence(fence);
        await vi.waitFor(() => expect(queue.queue.map(row => row.localId)).toEqual(['clear', 'held', 'parked-newer']));
    });

    it('delegates pre-POST compact cancellation through the registered cancel handler', async () => {
        await runOpencode({ startedBy: 'runner' });
        const options = harness.opencodeLoopArgs[0]!;
        const queue = options.messageQueue as MessageQueue2<OpencodeMode>;
        const bind = options.onSteerCancelHandlerChange as
            (handler: import('./utils/opencodeV2Steer').OpencodeSteerCancelHandler | null) => void;
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]![0] as
            (localId: string) => boolean | 'in-flight' | 'indeterminate' | 'consumed';
        queue.pushIsolated('', { permissionMode: 'default', model: null, operation: 'compact' }, 'compact');
        const batch = await queue.waitForDeferredBatch();
        expect(batch?.items.map(item => item.localId)).toEqual(['compact']);
        expect(cancelHandler('compact')).toBe('in-flight');
        let cancelled = false;
        bind((localId) => {
            if (localId !== 'compact' || cancelled) return undefined;
            cancelled = true;
            queue.releaseBatch(batch!);
            return true;
        });
        expect(cancelHandler('compact')).toBe(true);
        expect(cancelHandler('compact')).toBe(false);
    });

    it('releases the clear transition latch when the queued /clear is cancelled', async () => {
        await runOpencode({ startedBy: 'runner' });

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ message: string; mode: OpencodeMode; localId?: string }> };
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void);
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as
            ((localId: string) => boolean);

        userMessageHandler({ content: { text: '/clear' } }, 'queued-clear');
        userMessageHandler({ content: { text: '/plan' } }, 'held-plan');
        userMessageHandler({ content: { text: 'rejected while clear is queued' } }, 'rejected-before-cancel');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(cancelHandler('queued-clear')).toBe(true);
        expect(harness.session.emitMessagesConsumed).not.toHaveBeenCalledWith(
            ['rejected-before-cancel'], expect.anything()
        );

        userMessageHandler({ content: { text: 'continue in the source session' } }, 'after-cancel');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(harness.session.emitMessagesConsumed).toHaveBeenCalledWith(
            ['held-plan'], { clearQueuedThinkingGrace: true }
        );
        expect(messageQueue.queue).toEqual([
            expect.objectContaining({
                message: 'rejected while clear is queued',
                localId: 'rejected-before-cancel',
                mode: expect.objectContaining({ permissionMode: 'plan' })
            }),
            expect.objectContaining({
                message: 'continue in the source session',
                localId: 'after-cancel',
                mode: expect.objectContaining({ permissionMode: 'plan' })
            })
        ]);
    });

    it('kills the session before draining the local transcript', async () => {
        const order: string[] = [];
        mockOpencodeSession.kill.mockImplementationOnce(async () => { order.push('kill'); });
        mockOpencodeSession.localHistoryPublisher = {
            finish: async () => { order.push('finish'); return true; }
        } as unknown as LocalHistoryPublisher;
        await runOpencode({ startedBy: 'runner' });
        const lifecycleOptions = vi.mocked(createRunnerLifecycle).mock.calls[0]?.[0];

        await lifecycleOptions?.onBeforeClose?.();

        expect(order).toEqual(['kill', 'finish']);
    });

    it('runs the session kill handler before the runner lifecycle closes the session', async () => {
        await runOpencode({ startedBy: 'runner' });
        const lifecycleOptions = vi.mocked(createRunnerLifecycle).mock.calls[0]?.[0];

        await lifecycleOptions?.onBeforeClose?.();

        expect(mockOpencodeSession.kill).toHaveBeenCalledTimes(1);
    });

    it('removes an individually cancelled prompt held behind queued clear', async () => {
        await runOpencode({ startedBy: 'runner' });
        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as { queue: Array<{ localId?: string }> };
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string } }, localId?: string) => void);
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as ((localId: string) => boolean);
        userMessageHandler({ content: { text: '/clear' } }, 'queued-clear');
        userMessageHandler({ content: { text: 'keep me' } }, 'held-keep');
        userMessageHandler({ content: { text: 'cancel me' } }, 'held-cancel');
        for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
        expect(cancelHandler('held-cancel')).toBe(true);
        expect(cancelHandler('queued-clear')).toBe(true);
        await vi.waitFor(() => expect(messageQueue.queue.map((item) => item.localId)).toEqual(['held-keep']));
    });

    it('archives the source before asking the hub to spawn the fresh OpenCode process', async () => {
        harness.triggerClear = true;
        const order: string[] = [];
        lifecycleMock.cleanupConfirmed.mockImplementationOnce(async () => { order.push('cleanup'); });
        harness.reserveOpenCodeClearSession.mockImplementationOnce(async () => { order.push('reserve'); return 'fresh-session'; });
        harness.clearOpenCodeSession.mockImplementationOnce(async () => {
            order.push('spawn');
            return 'fresh-session';
        });
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        try {
            await runOpencode({ startedBy: 'runner' });
        } finally {
            exit.mockRestore();
        }

        expect(lifecycleMock.setArchiveReason).toHaveBeenCalledWith('Cleared by /clear');
        expect(lifecycleMock.setSessionEndReason).toHaveBeenCalledWith('cleared');
        expect(harness.clearOpenCodeSession).toHaveBeenCalledWith('source-session');
        expect(harness.confirmOpenCodeClearCleanup).toHaveBeenCalledWith('source-session', 'fresh-session');
        expect(order).toEqual(['reserve', 'cleanup', 'spawn']);
    });

    it('keeps archive-confirmation ownership beyond the old finite budget', async () => {
        vi.useFakeTimers();
        harness.triggerClear = true;
        const timeout = Object.assign(new Error('archive acknowledgement timed out'), { code: 'ETIMEDOUT' });
        for (let i = 0; i < 13; i++) {
            lifecycleMock.cleanupConfirmed.mockRejectedValueOnce(timeout);
        }
        lifecycleMock.cleanupConfirmed.mockResolvedValueOnce(undefined);
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        try {
            const run = runOpencode({ startedBy: 'runner' });
            await vi.runAllTimersAsync();
            await run;
            expect(lifecycleMock.cleanupConfirmed).toHaveBeenCalledTimes(14);
            expect(harness.clearOpenCodeSession).toHaveBeenCalledTimes(1);
        } finally {
            exit.mockRestore();
            vi.useRealTimers();
        }
    });

    it.each(['ECONNRESET', 'ECONNABORTED'] as const)('retries a lost durable-reservation response (%s) before native teardown', async (code) => {
        vi.useFakeTimers();
        harness.triggerClear = true;
        const transient = Object.assign(new Error('transient reservation error'), { code });
        harness.reserveOpenCodeClearSession.mockRejectedValueOnce(transient).mockResolvedValueOnce('fresh-session');
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        try {
            const run = runOpencode({ startedBy: 'runner' });
            await vi.runAllTimersAsync();
            await run;
            expect(harness.reserveOpenCodeClearSession).toHaveBeenCalledTimes(2);
            expect(lifecycleMock.cleanupConfirmed).toHaveBeenCalledTimes(1);
        } finally {
            exit.mockRestore();
            vi.useRealTimers();
        }
    });

    it('surfaces a fresh-session handoff failure instead of exiting cleanly after archival', async () => {
        harness.triggerClear = true;
        harness.clearOpenCodeSession.mockRejectedValueOnce(new Error('replacement link failed'));
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        try {
            await expect(runOpencode({ startedBy: 'runner' })).rejects.toThrow('replacement link failed');
        } finally {
            exit.mockRestore();
        }

        expect(lifecycleMock.cleanupConfirmed).toHaveBeenCalled();
        expect(exit).not.toHaveBeenCalled();
    });

    it('retries a transient abort notification before releasing cleanup-failure ownership', async () => {
        vi.useFakeTimers();
        harness.triggerCleanupFailure = true;
        const transient = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        harness.abortOpenCodeClearSession.mockRejectedValueOnce(transient).mockResolvedValueOnce('source-session');
        try {
            const run = runOpencode({ startedBy: 'runner' });
            await vi.runAllTimersAsync();
            await run;
            expect(harness.abortOpenCodeClearSession).toHaveBeenCalledTimes(2);
            expect(harness.abortOpenCodeClearSession).toHaveBeenLastCalledWith('source-session', 'fresh-session');
            expect(harness.clearOpenCodeSession).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps retry ownership beyond the old finite budget until the archived-source handoff succeeds', async () => {
        vi.useFakeTimers();
        harness.triggerClear = true;
        const transient = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        harness.clearOpenCodeSession
            .mockRejectedValueOnce(transient)
            .mockRejectedValueOnce(transient)
            .mockRejectedValueOnce(transient)
            .mockRejectedValueOnce(transient)
            .mockRejectedValueOnce(transient)
            .mockRejectedValueOnce(transient)
            .mockResolvedValueOnce('fresh-session');
        const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

        try {
            const run = runOpencode({ startedBy: 'runner' });
            await vi.runAllTimersAsync();
            await run;
            expect(harness.clearOpenCodeSession).toHaveBeenCalledTimes(7);
            expect(harness.clearOpenCodeSession).toHaveBeenNthCalledWith(1, 'source-session');
            expect(harness.clearOpenCodeSession).toHaveBeenNthCalledWith(7, 'source-session');
            expect(exit).toHaveBeenCalledWith(0);
        } finally {
            exit.mockRestore();
            vi.useRealTimers();
        }
    });

    it('keeps terminal-backed /clear explicit rather than archiving a session with no runner machine', async () => {
        await runOpencode({ startedBy: 'terminal' });
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;

        userMessageHandler!({ content: { text: '/clear' } }, 'local-terminal-clear');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        expect(harness.session.sendAgentMessage).toHaveBeenCalledWith(expect.objectContaining({
            message: '/clear is available only for runner-backed OpenCode sessions.'
        }));
    });

    it('queues /compact like a prompt while a remote-mode session is still initializing (ACP backend not ready yet), instead of rejecting it as not-yet-supported', async () => {
        // Reproduces a hostile-review finding: compactSupported alone
        // conflates "genuinely local mode" with "remote mode, but ACP
        // initialize + session load/new hasn't finished yet" — a regular
        // prompt sent in that exact same startup window queues normally and
        // just waits, but /compact used to get an immediate not-yet-supported
        // reply instead, even though the session is (or is about to be) in
        // remote mode. sessionWrapperRef.current?.mode (mocked here via
        // mockOpencodeSession.mode, delivered through onSessionReady) is what
        // now distinguishes the two — deliberately never call
        // onCompactAvailabilityChange(true) here, since the whole point is
        // that this must queue even while it's still false.
        mockOpencodeSession.mode = 'remote';
        await runOpencode({});

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ message: string; mode: { operation?: string }; localId?: string; isolate?: boolean }> };

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        expect(userMessageHandler).toBeDefined();

        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact-pending');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        // Must not get the not-yet-supported reply.
        expect(harness.session.sendAgentMessage).not.toHaveBeenCalled();
        // Must be queued exactly like the compactSupported===true case above.
        expect(messageQueue.queue).toEqual([
            {
                message: '',
                mode: expect.objectContaining({ operation: 'compact' }),
                modeHash: expect.any(String),
                localId: 'local-compact-pending',
                isolate: true
            }
        ]);
    });

    it('falls back to a not-yet-supported message for /compact when compact is not available (e.g. local mode)', async () => {
        await runOpencode({});
        // Deliberately do not call onCompactAvailabilityChange(true) — this
        // is the state a local-mode session stays in (loop.ts resets it to
        // false on every local entry and opencodeLocalLauncher never sets it
        // true).

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact-none');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        const messages = harness.session.sendAgentMessage.mock.calls.map((call) => (call[0] as { message: string }).message);
        expect(messages).toEqual(['/compact is not yet supported in HAPI OpenCode sessions.']);

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as { queue: unknown[] };
        expect(messageQueue.queue).toEqual([]);
    });

    it('stops queuing /compact once availability is reset to false (e.g. a remote->local handoff mid-session)', async () => {
        await runOpencode({});

        // Faithful to real production timing: session.mode stays 'remote'
        // throughout the whole teardown window (onLeavingRemote firing
        // synchronously as the very first action of requestExit(), long
        // before runMainLoop() actually returns and mode flips back to
        // 'local') — see AgentSessionBase.onModeChange and
        // OpencodeRemoteLauncher.onLeavingRemote's doc comments. A hostile
        // review found that omitting this from the mock let a real
        // regression slip through: the mode-based /compact queuing fix
        // for the *startup* window (mode:'remote' but not yet ready) also
        // accidentally re-opened queuing during *this* teardown window,
        // since both look identical if you only check `mode !== 'remote'`.
        mockOpencodeSession.mode = 'remote';

        const onCompactAvailabilityChange = harness.opencodeLoopArgs[0]?.onCompactAvailabilityChange as
            ((available: boolean) => void) | undefined;
        onCompactAvailabilityChange!(true);
        onCompactAvailabilityChange!(false);

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact-reset');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        const messages = harness.session.sendAgentMessage.mock.calls.map((call) => (call[0] as { message: string }).message);
        expect(messages).toEqual(['/compact is not yet supported in HAPI OpenCode sessions.']);

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as { queue: unknown[] };
        expect(messageQueue.queue).toEqual([]);
    });

    it('resumes queuing /compact once a torn-down session re-enters remote mode (compactTeardownInProgress resets on the next remote entry)', async () => {
        // Locks in the other half of compactTeardownInProgress's contract:
        // it must not get stuck true forever after one teardown, or every
        // later remote re-entry's startup window (the case the "queues
        // /compact like a prompt while..." test above covers) would
        // incorrectly reject /compact too.
        //
        // Round 2 of the review-cycle that produced this test found the
        // first version didn't actually discriminate the fix: it left
        // `mockOpencodeSession.mode` at 'remote' throughout, so the gate's
        // `mode !== 'remote'` clause was permanently false and the test
        // would have passed identically even if compactTeardownInProgress
        // never reset (or didn't exist at all). Faithfully modeling the
        // real local interlude between the two remote attempts — mode
        // actually flips to 'local' once the first remote launcher's
        // runMainLoop() fully unwinds, per AgentSessionBase.onModeChange —
        // is what makes this test sensitive to the reset specifically.
        mockOpencodeSession.mode = 'remote';

        await runOpencode({});

        const onCompactAvailabilityChange = harness.opencodeLoopArgs[0]?.onCompactAvailabilityChange as
            ((available: boolean) => void) | undefined;
        const onModeChange = harness.opencodeLoopArgs[0]?.onModeChange as
            ((mode: 'local' | 'remote') => void) | undefined;
        expect(onModeChange).toBeDefined();

        const messageQueue = harness.opencodeLoopArgs[0]?.messageQueue as
            { queue: Array<{ message: string; mode: { operation?: string }; localId?: string; isolate?: boolean }> };
        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;

        // First remote attempt becomes ready, then tears down.
        onCompactAvailabilityChange!(true);
        onCompactAvailabilityChange!(false);

        // Local interlude — mode genuinely flips to 'local' here in
        // production. Sanity-check /compact is still correctly rejected
        // during it (proves the interlude is real, not cosmetic).
        mockOpencodeSession.mode = 'local';
        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact-interlude');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }
        expect(harness.session.sendAgentMessage).toHaveBeenCalledTimes(1);
        expect(messageQueue.queue).toEqual([]);

        // The next remote attempt begins: mode flips back to 'remote' and
        // onModeChange fires on that exact transition — this is what
        // compactTeardownInProgress's reset actually depends on.
        mockOpencodeSession.mode = 'remote';
        onModeChange!('remote');

        userMessageHandler!({ content: { text: '/compact' } }, 'local-compact-reentry');
        for (let i = 0; i < 5; i++) {
            await new Promise((resolve) => setTimeout(resolve, 0));
        }

        // Still only the one not-yet-supported reply from the interlude
        // above — the re-entry /compact must queue, not get a second reply.
        expect(harness.session.sendAgentMessage).toHaveBeenCalledTimes(1);
        expect(messageQueue.queue).toEqual([
            {
                message: '',
                mode: expect.objectContaining({ operation: 'compact' }),
                modeHash: expect.any(String),
                localId: 'local-compact-reentry',
                isolate: true
            }
        ]);
    });

    it('cancels a slash command that is cancelled before listSlashCommands resolves', async () => {
        let releaseListSlashCommands: () => void = () => {};
        const slashCommandsPromise = new Promise<unknown[]>((resolve) => {
            releaseListSlashCommands = () => resolve([]);
        });
        harness.listSlashCommands.mockReset();
        harness.listSlashCommands.mockReturnValue(slashCommandsPromise);

        await runOpencode({});

        const userMessageHandler = harness.session.onUserMessage.mock.calls[0]?.[0] as
            ((msg: { content: { text: string; attachments?: unknown[] } }, localId?: string) => void)
            | undefined;
        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as
            ((localId: string) => boolean) | undefined;
        expect(userMessageHandler).toBeDefined();
        expect(cancelHandler).toBeDefined();

        userMessageHandler!({ content: { text: '/status' } }, 'local-1');
        // Cancel arrives while listSlashCommands is still pending — the queue
        // is empty, so without the preparing-localIds bookkeeping the cancel
        // would return false and the slash reply would still fire when the
        // chain resumes.
        expect(cancelHandler!('local-1')).toBe(true);
        releaseListSlashCommands();
        // Drain microtasks so the chain runs the cancellation short-circuit.
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(harness.session.sendAgentMessage).not.toHaveBeenCalled();
        expect(harness.session.emitMessagesConsumed).not.toHaveBeenCalled();
    });

    it('bounds the unmatched-cancel tracking Set so it cannot grow unboundedly over a long session', async () => {
        await runOpencode({});

        const cancelHandler = harness.session.onCancelQueuedMessage.mock.calls[0]?.[0] as
            ((localId: string) => boolean) | undefined;
        const isLocalIdCancelled = harness.opencodeLoopArgs[0]?.isLocalIdCancelled as
            ((localId: string) => boolean) | undefined;
        expect(cancelHandler).toBeDefined();
        expect(isLocalIdCancelled).toBeDefined();

        // None of these localIds are in the queue or in the pre-enqueue
        // preparing window, so every call falls into the fallback branch
        // that records it as a possible dequeued-compact cancel. Simulate
        // far more of these than could ever realistically be in flight at
        // once (see the comment on `cancelledDequeuedLocalIds` in
        // runOpencode.ts for why this branch is only reachable during a
        // brief per-message ack race) to prove the tracking Set evicts its
        // oldest entries instead of growing forever.
        const localIds = Array.from({ length: 200 }, (_, i) => `unmatched-${i}`);
        for (const localId of localIds) {
            cancelHandler!(localId);
        }

        // The earliest entries must have been evicted...
        expect(isLocalIdCancelled!('unmatched-0')).toBe(false);
        // ...while a recent one is still tracked (delete-and-return: true
        // once, then gone).
        const lastLocalId = localIds[localIds.length - 1]!;
        expect(isLocalIdCancelled!(lastLocalId)).toBe(true);
        expect(isLocalIdCancelled!(lastLocalId)).toBe(false);
    });
    it('preserves dispatch and consumption outcomes through the registered cancel callback', async () => {
        await runOpencode({});
        const queue = harness.opencodeLoopArgs[0]?.messageQueue as MessageQueue2<OpencodeMode>;
        const cancel = harness.session.onCancelQueuedMessage.mock.calls[0][0] as
            (id: string) => boolean | 'in-flight' | 'indeterminate' | 'consumed';
        queue.push('correction', { permissionMode: 'default', model: null }, 'reserved');
        const reservation = queue.takeByLocalId('reserved')!;
        expect(queue.beginReservationDispatch(reservation)).toBe(true);
        expect(cancel('reserved')).toBe('in-flight');
        expect(cancel('reserved')).toBe('in-flight');
        expect(queue.commitReservation(reservation)).toBe(true);
        expect(cancel('reserved')).toBe('consumed');
        vi.spyOn(queue, 'cancelByLocalId').mockReturnValueOnce('indeterminate');
        expect(cancel('unresolved')).toBe('indeterminate');
        queue.push('user-resolvable', { permissionMode: 'default', model: null }, 'unknown');
        const unknown = queue.takeByLocalId('unknown')!;
        queue.beginReservationDispatch(unknown);
        queue.markReservationIndeterminate(unknown);
        expect(cancel('unknown')).toBe(true);
    });

});
