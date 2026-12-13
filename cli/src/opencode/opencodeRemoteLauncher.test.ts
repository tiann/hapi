import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import type { OpencodeMode, PermissionMode } from './types';
import { OpenCodeRewind, OpenCodeRuntimeGate } from './rewind';
import { configuration } from '@/configuration';
import { getProcessStartMarker } from '@/utils/process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpencodeConversationHistory } from './conversationHistory';
import type { OpenCodeRewindOperation } from '@hapi/protocol/schemas';
import type { OpenCodeRewindReport } from '@hapi/protocol/apiTypes';
import { AcpSdkBackend } from '@/agent/backends/acp/AcpSdkBackend';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { getOpencodeNativeToolInstruction } from './utils/systemPrompt';
import type { PromptContent } from '@/agent/types';
import { ACP_INDETERMINATE_SYMBOL } from '@/agent/backends/acp/AcpStdioTransport';
import { OPENCODE_PROVIDER_TEXT_MAX_LENGTH } from './utils/opencodeErrorText';
import { hashObject } from '@/utils/deterministicJson';
import axios from 'axios';
import { ApiSessionClient } from '@/api/apiSession';


const harness = vi.hoisted(() => ({
    backendOverride: null as AcpSdkBackend | null,
    transcriptFetchImpl: null as null | (() => Promise<Response>),
    servePid: null as number | null,
    servePidCalls: [] as number[][],
    setModelArgs: [] as Array<{ sessionId: string; modelId: string; flavor?: string }>,
    setConfigOptionArgs: [] as Array<{ sessionId: string; configId: string; value: string }>,
    promptCount: 0,
    promptContents: [] as PromptContent[][],
    refreshSessionInfoCalls: [] as Array<{ sessionId: string; cwd: string }>,
    bridgeOptions: null as { onChangeTitle?: () => void; skillLookup?: { workingDirectory: string; flavor: string } } | null,
    events: [] as string[],
    cleanupEvents: [] as string[],
    setModelImpl: null as null | ((sessionId: string, modelId: string) => Promise<void>),
    setConfigOptionImpl: null as null | ((sessionId: string, configId: string, value: string) => Promise<void>),
    thoughtLevelOption: null as null | { id: string; currentValue?: string; options: Array<{ value: string; name?: string }> },
    // Records the events-array length at each getThoughtLevelConfigOption call,
    // so tests can order lookups against setModel/prompt events without
    // polluting the events list other assertions compare exactly.
    thoughtLevelLookups: [] as number[],
    stderrHandler: null as null | ((error: { type: string; message: string; raw: string }) => void),
    hangPrompt: false,
    resolvePrompt: null as null | (() => void),
    // The message callback backend.prompt() receives, so tests can emit
    // AgentMessages (e.g. live vs settled text) without a real backend.
    promptOnMessage: null as null | ((message: unknown) => void),
    cancelPrompt: vi.fn(async (_sessionId: string) => {}),
    // Lets a test take full manual control of when a given prompt() call
    // resolves, instead of the fixed-one-tick setImmediate delay below —
    // needed to deterministically test ordering against /compact without
    // guessing tick counts.
    promptImpl: null as null | (() => Promise<void>),
    beforePromptShouldSend: null as null | (() => Promise<void> | void),
    sessionModelsMetadata: undefined as undefined | { currentModelId: string; availableModels: unknown[] },
    // Lets a test hold handleAbort()'s cancelPrompt() call pending, so it
    // can assert something happened *before* handleAbort()'s async teardown
    // finished rather than merely by the time it eventually settles.
    cancelPromptImpl: null as null | (() => Promise<void>),
    // Lets a test hold backend.newSession() pending, to simulate a
    // terminal switch-to-local/exit landing during session initialization
    // — before RPC 'abort'/'switch' handlers even exist (they're only
    // registered once initialization finishes), so that race can only be
    // reproduced via the terminal UI's onExit/onSwitchToLocal callbacks,
    // not rpcHandlers.
    newSessionImpl: null as null | (() => Promise<string>),
    loadSessionImpl: null as null | (() => Promise<string>),
    clientMetadata: undefined as undefined | Record<string, unknown>,
    metadataUpdates: [] as Array<Record<string, unknown>>,
    disconnectImpl: null as null | (() => Promise<void>),
    permissionCancelError: null as Error | null,
    permissionCancelReasons: [] as string[],
    serverStopError: null as Error | null,
    eventStreamOptions: [] as Array<{
        baseUrl: string;
        directory: string;
        sessionId: string;
        onRetry: (retry: { attempt: number; message: string }) => void;
        onEvent?: (type: string, properties: Record<string, unknown>, eventId?: string) => void;
    }>,
    eventStreamCloseCount: 0,
    // Soft-steer (mid-turn inject) controls.
    softSteerCalls: [] as Array<{ sessionId: string; content: unknown[] }>,
    softSteerDispatchError: null as Error | null,
    // Lets a test hold beginSoftSteerPrompt()'s dispatched promise pending.
    deferSoftSteerDispatch: null as Promise<void> | null,
    // Lets a test hold the concurrent prompt's completion pending, so
    // "dispatch returned but completion pending" is observable.
    deferSoftSteer: null as Promise<void> | null,
    softSteerThrow: null as Error | null,
    // Lets a test hold the durable dispatching-state write pending, so the
    // foreground prompt can finish (or an abort can land) mid-persistence.
    deferSteerState: null as Promise<void> | null,
    steerStateCalls: [] as Array<{ localIds: string[]; state: string }>,
    steerStateResult: true as boolean,
    promptGeneration: 1,
    abortSoftSteersCalls: 0,
    // Explicit override for isPromptRequestInFlight(); null keeps the
    // events-derived default (true between prompt:start and prompt:end).
    promptRequestInFlight: null as null | boolean,
    // v2-compat harness: flavor detection + port/password discovery stubs.
    detectedVersion: null as null | 'v1' | 'v2',
    detectedRelease: null as null | string,
    backendAgentVersion: undefined as undefined | null | string,
    recoverChildExit: false,
    exitListener: null as null | ((error: Error, details: { childProcessExited: boolean }) => void),
    verifyTerminationResult: true,
    hasWriterCapture: true,
    discoverV2Rest: true,
    advertisesCompact: true,
    commandCatalogPending: false,
    onAvailableCommandsUpdate: null as null | ((sessionId: string) => void),
    loopbackListeners: [] as number[],
    discoveredPort: null as null | number,
    discoveredPassword: null as null | string,
    backendPid: 4242 as null | number,
    createBackendArgs: [] as Array<Record<string, unknown>>,
    createdBackends: [] as Array<Record<string, unknown>>,
    v2DiscoveryCalls: [] as Array<{ beforeSnapshot: Set<number>; ownerPids?: number[] | null }>,
    v2PasswordCalls: [] as Array<{ pid: number }>
}));

// Captures the RemoteLauncherDisplayContext (including onExit/
// onSwitchToLocal) that RemoteLauncherBase.setupTerminal() passes to
// OpencodeDisplay via ink's render() — but only when `hasTTY` is true, since
// setupTerminal() gates the real render() call on it. None of the other
// tests in this file force isTTY, so this mock is inert for them (render()
// is simply never called) and this hoisted state stays untouched.
const inkHarness = vi.hoisted(() => ({
    lastRenderProps: null as null | { onExit?: () => void | Promise<void>; onSwitchToLocal?: () => void | Promise<void> }
}));

vi.mock('ink', () => ({
    render: vi.fn((element: { props?: { onExit?: () => void | Promise<void>; onSwitchToLocal?: () => void | Promise<void> } }) => {
        inkHarness.lastRenderProps = element.props ?? null;
        return { unmount: () => {} };
    })
}));

vi.mock('./utils/opencodeBackend', () => ({
    allocateFreePort: vi.fn(async () => 48273),
    createOpencodeBackend: vi.fn((opts?: Record<string, unknown>) => {
        harness.createBackendArgs.push(opts ?? {});
        if (harness.backendOverride) return harness.backendOverride;
        const backend = {
        initialize: vi.fn(async () => {}),
        newSession: vi.fn(async () => {
            if (harness.newSessionImpl) {
                return harness.newSessionImpl();
            }
            return 'acp-session-1';
        }),
        loadSession: vi.fn(async () => {
            if (harness.loadSessionImpl) {
                return harness.loadSessionImpl();
            }
            return 'acp-session-1';
        }),
        setModel: vi.fn(async (sessionId: string, modelId: string, opts?: { flavor?: string }) => {
            harness.events.push(`setModel:${modelId}`);
            harness.setModelArgs.push({ sessionId, modelId, flavor: opts?.flavor });
            if (harness.setModelImpl) {
                await harness.setModelImpl(sessionId, modelId);
            }
            // Mirror AcpSdkBackend's optimistic currentModelId update for the
            // opencode flavor (see updateCurrentModelOptimistic) so a
            // subsequent getSessionModelsMetadata() call in the same test
            // reflects the switch — needed to verify /compact runs under the
            // model a batch just switched to, not a stale cached one.
            if (harness.sessionModelsMetadata) {
                harness.sessionModelsMetadata = { ...harness.sessionModelsMetadata, currentModelId: modelId };
            }
        }),
        setConfigOption: vi.fn(async (sessionId: string, configId: string, value: string) => {
            harness.events.push(`setConfigOption:${value}`);
            harness.setConfigOptionArgs.push({ sessionId, configId, value });
            if (harness.setConfigOptionImpl) {
                await harness.setConfigOptionImpl(sessionId, configId, value);
            }
            if (harness.thoughtLevelOption) {
                harness.thoughtLevelOption = { ...harness.thoughtLevelOption, currentValue: value };
            }
        }),
        prompt: vi.fn(async (_sessionId: string, content: PromptContent[], onMessage?: (message: unknown) => void,
            options?: { shouldSend?: () => boolean }) => {
            if (harness.beforePromptShouldSend) await harness.beforePromptShouldSend();
            if (options?.shouldSend?.() === false) return false;
            harness.promptOnMessage = onMessage ?? null;
            harness.promptContents.push(content);
            harness.events.push('prompt:start');
            harness.promptCount++;
            if (harness.hangPrompt) {
                await new Promise<void>((resolve) => {
                    harness.resolvePrompt = resolve;
                });
            } else if (harness.promptImpl) {
                await harness.promptImpl();
            } else {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            harness.events.push('prompt:end');
            return true;
        }),
        isPromptRequestInFlight: vi.fn(() =>
            // The override models the real backend's window where ACP already
            // answered session/prompt but prompt() is still draining updates.
            harness.promptRequestInFlight !== null
                ? harness.promptRequestInFlight
                : harness.events.lastIndexOf('prompt:start') > harness.events.lastIndexOf('prompt:end')
        ),
        cancelPrompt: vi.fn(async (sessionId: string) => {
            await harness.cancelPrompt(sessionId);
            if (harness.cancelPromptImpl) {
                await harness.cancelPromptImpl();
            }
        }),
        getPromptGeneration: vi.fn(() => harness.promptGeneration),
        beginSoftSteerPrompt: vi.fn((sessionId: string, content: unknown[]) => {
            harness.softSteerCalls.push({ sessionId, content });
            if (harness.softSteerThrow) throw harness.softSteerThrow;
            return {
                dispatched: harness.softSteerDispatchError
                    ? Promise.reject(harness.softSteerDispatchError)
                    : (harness.deferSoftSteerDispatch ?? Promise.resolve()),
                completed: harness.deferSoftSteer ?? Promise.resolve()
            };
        }),
        abortSoftSteers: vi.fn(() => { harness.abortSoftSteersCalls++; }),
        respondToPermission: vi.fn(async () => {}),
        onStderrError: vi.fn((handler: (error: { type: string; message: string; raw: string }) => void) => {
            harness.stderrHandler = handler;
        }),
        setSessionInfoUpdateListener: vi.fn(),
        refreshSessionInfo: vi.fn(async (sessionId: string, cwd: string) => {
            harness.refreshSessionInfoCalls.push({ sessionId, cwd });
        }),
        onPermissionRequest: vi.fn(),
        disconnect: vi.fn(async (opts?: { verifyTermination?: boolean }) => {
            harness.cleanupEvents.push('cleanup:disconnect');
            if (harness.disconnectImpl) {
                await harness.disconnectImpl();
            }
            return opts?.verifyTermination ? harness.verifyTerminationResult : undefined;
        }),
        getSessionModelsMetadata: vi.fn(() => harness.sessionModelsMetadata),
        hasAvailableCommand: vi.fn((_id: string, command: string) => command === 'compact' && harness.advertisesCompact),
        hasSessionAvailableCommands: vi.fn(() => !harness.commandCatalogPending),
        setAvailableCommandsUpdateListener: vi.fn((listener: ((sessionId: string) => void) | null) => {
            harness.onAvailableCommandsUpdate = listener;
        }),
        getThoughtLevelConfigOption: vi.fn(() => {
            harness.thoughtLevelLookups.push(harness.events.length);
            return harness.thoughtLevelOption ?? undefined;
        }),
        // Real AcpSdkBackend.suppressUpdatesDuring swaps out the message
        // handler around `fn`; that detail is irrelevant to these
        // launcher-level tests (which never assert on ACP session/update
        // forwarding), so the stub is a transparent pass-through.
        suppressUpdatesDuring: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => fn()),
        getProcessPid: vi.fn(() => harness.backendPid),
        getAgentVersion: vi.fn(() => harness.backendAgentVersion !== undefined ? harness.backendAgentVersion : (harness.detectedRelease ?? null)),
        setUnexpectedExitListener: vi.fn((listener: ((error: Error, details: { childProcessExited: boolean }) => void) | null) => {
            harness.exitListener = listener;
        }),
        hasWriterCapture: harness.hasWriterCapture
        };
        harness.createdBackends.push(backend);
        return backend;
    }),
    shouldDiscoverOpencodeV2Rest: () => harness.discoverV2Rest,
    listChildPids: vi.fn(async () => []),
    detectOpencodeFlavorVersion: vi.fn(async () => harness.detectedVersion ?? 'v1'),
    detectOpencodeVersion: vi.fn(async () => ({ major: harness.detectedVersion ?? 'v1', version: harness.detectedRelease ?? null })),
    parseOpencodeVersion: vi.fn((raw: string | null | undefined) => {
        const trimmed = raw?.trim() ?? '';
        const match = /v?(\d+)\./.exec(trimmed);
        const major = match ? Number.parseInt(match[1]!, 10) : Number.NaN;
        const release = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+)$/.exec(trimmed);
        return { major: major === 2 ? 'v2' : 'v1', version: release?.[1] ?? null };
    }),
    canRecoverOpencodeChildExit: vi.fn((detected?: { major: string; version: string | null }) =>
        harness.recoverChildExit
        && (!detected || (detected.major === 'v2' && (detected.version === '2.3.0' || detected.version === '2.3.2')))
    ),
    listLoopbackListeners: vi.fn(async () => new Set(harness.loopbackListeners)),
    discoverOpencodeV2RestPort: vi.fn(async (opts: { beforeSnapshot: Set<number>; ownerPids?: number[] }) => {
        harness.v2DiscoveryCalls.push({ beforeSnapshot: opts.beforeSnapshot, ownerPids: opts.ownerPids ?? null });
        return harness.discoveredPort;
    }),
    findOpencodeServePid: vi.fn(async (opts: { rootPids: number[] }) => {
        harness.servePidCalls.push(opts.rootPids);
        return harness.servePid;
    }),}));

vi.mock('@/codex/utils/buildHapiMcpBridge', () => ({
    buildHapiMcpBridge: async (_client: unknown, options?: { onChangeTitle?: () => void; skillLookup?: { workingDirectory: string; flavor: string } }) => {
        harness.bridgeOptions = options ?? null;
        return {
            server: { stop: () => { harness.cleanupEvents.push('cleanup:server-stop'); if (harness.serverStopError) throw harness.serverStopError; } },
            mcpServers: {}
        };
    }
}));

vi.mock('./utils/permissionHandler', () => ({
    OpencodePermissionHandler: class {
        beginTurn(): void {}
        async cancelAll(reason?: string): Promise<void> { harness.permissionCancelReasons.push(String(reason)); harness.cleanupEvents.push('cleanup:permission'); if (harness.permissionCancelError) throw harness.permissionCancelError; }
    }
}));

vi.mock('@/ui/ink/OpencodeDisplay', () => ({
    OpencodeDisplay: () => null
}));

const compactHarness = vi.hoisted(() => ({
    calls: [] as Array<{ baseUrl: string; sessionId: string; providerId: string; modelId: string; signal?: AbortSignal }>,
    v2Calls: [] as Array<{ baseUrl: string; sessionId: string; providerId: string; modelId: string; password: string; signal?: AbortSignal }>,
    v2VerifyCalls: [] as Array<{ baseUrl: string; sessionId: string; password: string; signal?: AbortSignal }>,
    v2VerifyResult: { status: 'success', text: 'v2 summary text' } as
        | { status: 'success'; text: string }
        | { status: 'failed'; reason: string }
        | { status: 'unverified'; reason: string },
    operationEvents: [] as string[],
    result: { ok: true } as { ok: true } | { ok: false; error: string },
    markerSnapshotCalls: [] as Array<{ baseUrl: string; sessionId: string; signal?: AbortSignal }>,
    markerSnapshot: { markerIds: ['before-this-request'] } as { markerIds: string[] } | null,
    // Lets tests hold the pre-POST snapshot GET until plain Stop aborts it.
    snapshotImpl: null as null | ((opts: { baseUrl: string; sessionId: string; signal?: AbortSignal }) => Promise<{ markerIds: string[] } | null>),
    resultCalls: [] as Array<{ baseUrl: string; sessionId: string; markerIdsBefore: string[] | null; signal?: AbortSignal }>,
    compactionResult: { status: 'success', text: '## Objective\n- Did the thing' } as
        | { status: 'success'; text: string }
        | { status: 'failed'; reason: string }
        | { status: 'unverified'; reason: string },
    // Lets a test simulate a REST call that only settles once its signal is
    // aborted (mirroring how a real fetch() behaves under AbortSignal) —
    // needed to test that handleAbort() actually unblocks an in-flight
    // /compact instead of the default immediate-resolve behavior below.
    triggerImpl: null as null | ((opts: { baseUrl: string; sessionId: string; providerId: string; modelId: string; signal?: AbortSignal }) => Promise<{ ok: true } | { ok: false; error: string }>),
    triggerV2Impl: null as null | ((opts: { baseUrl: string; sessionId: string; providerId: string; modelId: string; password: string; signal?: AbortSignal }) => Promise<{ kind: 'admitted'; compactionId: string | null } | { kind: 'rejected'; error: string } | { kind: 'transport-error'; message: string }>),
    preExistingCompactionIds: [] as string[] | null,
    servePid: null as number | null,
    servePidCalls: [] as number[][],
    snapshotV2Impl: null as null | ((signal: AbortSignal | null) => Promise<string[] | null>),
    pollImpl: null as null | ((opts: { baseUrl: string; sessionId: string; password: string; signal?: AbortSignal; expectedCompactionId?: string | null; excludeCompactionIds?: string[] | null }) => Promise<
        | { status: 'success'; text: string }
        | { status: 'failed'; reason: string }
        | { status: 'unverified'; reason: string }
    >),
    // Same idea, for semantic-result GET that runs after a successful POST.
    resultImpl: null as null | ((opts: { baseUrl: string; sessionId: string; markerIdsBefore: string[] | null; signal?: AbortSignal }) => Promise<
        | { status: 'success'; text: string }
        | { status: 'failed'; reason: string }
        | { status: 'unverified'; reason: string }
    >)
}));

// Native network reads are controlled independently of the stream fixture.
vi.mock('./utils/opencodeNativeTranscript', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./utils/opencodeNativeTranscript')>();
    return { OpencodeNativeTranscript: class extends actual.OpencodeNativeTranscript {
        constructor(options: ConstructorParameters<typeof actual.OpencodeNativeTranscript>[0]) {
            super({ ...options, fetchImpl: async () => harness.transcriptFetchImpl
                ? await harness.transcriptFetchImpl()
                : Response.json([]) });
        }
    } };
});

// Partial: only the subscription is stubbed. The retry formatter is pure and
// its output is part of what this launcher is asserted to forward.
vi.mock('./utils/opencodeEventStream', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./utils/opencodeEventStream')>()),
    subscribeToOpencodeEvents: vi.fn((options: {
        baseUrl: string;
        directory: string;
        sessionId: string;
        onRetry: (retry: { attempt: number; message: string }) => void;
        onEvent?: (type: string, properties: Record<string, unknown>, eventId?: string) => void;
    }) => {
        harness.eventStreamOptions.push(options);
        return {
            close: () => {
                harness.eventStreamCloseCount++;
            }
        };
    })
}));

vi.mock('./utils/opencodeCompactBridge', () => ({
    readOpencodeV2ServerPassword: vi.fn(async (pid: number) => {
        harness.v2PasswordCalls.push({ pid });
        return harness.discoveredPassword;
    }),
    captureCompactionIdsV2: vi.fn(async (opts?: { signal?: AbortSignal }) => {
        if (compactHarness.snapshotV2Impl) {
            return compactHarness.snapshotV2Impl(opts?.signal ?? null);
        }
        return compactHarness.preExistingCompactionIds ?? null;
    }),
    triggerOpencodeCompactV2: vi.fn(async (opts: { baseUrl: string; sessionId: string; providerId: string; modelId: string; password: string; signal?: AbortSignal }) => {
        compactHarness.operationEvents.push('triggerV2');
        compactHarness.v2Calls.push(opts);
        if (compactHarness.triggerV2Impl) {
            return compactHarness.triggerV2Impl(opts);
        }
        return { kind: 'admitted' as const, compactionId: 'msg_admitted_1' };
    }),
    fetchCompactionResultV2: vi.fn(async (opts: { baseUrl: string; sessionId: string; password: string }) => {
        compactHarness.operationEvents.push('verifyV2');
        compactHarness.v2VerifyCalls.push(opts);
        return compactHarness.v2VerifyResult;
    }),
    pollCompactionResultV2: vi.fn(async (opts: { baseUrl: string; sessionId: string; password: string; signal?: AbortSignal; expectedCompactionId?: string | null; excludeCompactionIds?: string[] | null }) => {
        compactHarness.operationEvents.push('verifyV2');
        compactHarness.v2VerifyCalls.push(opts);
        if (compactHarness.pollImpl) {
            return compactHarness.pollImpl(opts);
        }
        return compactHarness.v2VerifyResult;
    }),
    splitProviderModel: (combined: string | null | undefined) => {
        if (!combined) return null;
        const idx = combined.indexOf('/');
        if (idx <= 0 || idx === combined.length - 1) return null;
        return { providerId: combined.slice(0, idx), modelId: combined.slice(idx + 1) };
    },
    triggerOpencodeCompact: vi.fn(async (opts: { baseUrl: string; sessionId: string; providerId: string; modelId: string; signal?: AbortSignal }) => {
        compactHarness.operationEvents.push('trigger');
        compactHarness.calls.push(opts);
        if (compactHarness.triggerImpl) {
            return compactHarness.triggerImpl(opts);
        }
        return compactHarness.result;
    }),
    captureCompactionMarkerSnapshot: vi.fn(async (opts: { baseUrl: string; sessionId: string; signal?: AbortSignal }) => {
        compactHarness.operationEvents.push('snapshot');
        compactHarness.markerSnapshotCalls.push(opts);
        if (compactHarness.snapshotImpl) {
            return compactHarness.snapshotImpl(opts);
        }
        return compactHarness.markerSnapshot;
    }),
    fetchCompactionResult: vi.fn(async (opts: { baseUrl: string; sessionId: string; markerIdsBefore: string[] | null; signal?: AbortSignal }) => {
        compactHarness.operationEvents.push('result');
        compactHarness.resultCalls.push(opts);
        if (compactHarness.resultImpl) {
            return compactHarness.resultImpl(opts);
        }
        return compactHarness.compactionResult;
    })
}));

const roundSummaryHarness = vi.hoisted(() => ({
    snapshotCalls: [] as Array<{ baseUrl: string; sessionId: string }>,
    summaryCalls: [] as Array<{ promptText: string; durationMs: number; snapshot: { messageIds: string[] } }>,
    snapshot: { messageIds: [] } as { messageIds: string[] } | null,
    snapshotImpl: null as null | (() => Promise<unknown>),
    summary: {
        usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        modelUsage: { 'openai/gpt-5.4': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
        numTurns: 1,
        durationMs: 10
    } as unknown | null,
    summaryImpl: null as null | ((opts: { promptText: string }) => Promise<unknown>)
}));

vi.mock('./utils/opencodeRoundSummary', () => ({
    captureOpencodeRoundSnapshot: vi.fn(async (opts: { baseUrl: string; sessionId: string }) => {
        roundSummaryHarness.snapshotCalls.push(opts);
        if (roundSummaryHarness.snapshotImpl) return roundSummaryHarness.snapshotImpl();
        return roundSummaryHarness.snapshot;
    }),
    fetchOpencodeRoundSummary: vi.fn(async (opts: { promptText: string; durationMs: number; snapshot: { messageIds: string[] } }) => {
        roundSummaryHarness.summaryCalls.push(opts);
        const summary = roundSummaryHarness.summaryImpl
            ? await roundSummaryHarness.summaryImpl(opts)
            : harness.events.lastIndexOf('prompt:start') > harness.events.lastIndexOf('prompt:end')
                ? null
                : roundSummaryHarness.summary;
        return {
            snapshot: { messageIds: [...opts.snapshot.messageIds, 'post-' + roundSummaryHarness.summaryCalls.length] },
            summary
        };
    })
}));

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: vi.fn(),
        warn: vi.fn(),
        info: vi.fn()
    }
}));

import { opencodeRemoteLauncher, selectAbortStatusMessage } from './opencodeRemoteLauncher';

afterEach(() => {
    harness.backendOverride = null;
    harness.clientMetadata = undefined;
    harness.metadataUpdates.length = 0;
});

function createRewindHubProcess() {
    const database = join(mkdtempSync(join(tmpdir(), 'opencode-rewind-hub-r1-')), 'hub.sqlite');
    const hubSource = join(process.cwd(), '..', 'hub', 'src');
    const source = `
        import { Store } from ${JSON.stringify(join(hubSource, 'store', 'index.ts'))};
        import { SyncEngine } from ${JSON.stringify(join(hubSource, 'sync', 'syncEngine.ts'))};
        import { RpcRegistry } from ${JSON.stringify(join(hubSource, 'socket', 'rpcRegistry.ts'))};
        import { createInterface } from 'node:readline';
        const store = new Store(process.env.REWIND_TEST_DB);
        const engines = []; const pending = new Map(); let engine; let session; let delivery;
        const send = value => process.stdout.write('@@' + JSON.stringify(value) + '\\n');
        const cliNamespace = { to: () => ({ emit: (event, update) => { if (event === 'update') delivery = update; } }) };
        function startEngine() {
            engine = new SyncEngine(store, { of: () => cliNamespace }, new RpcRegistry(), { broadcast() {} }); engines.push(engine);
            if (session) engine.handleSessionAlive({ sid:session.id, time:Date.now(), mode:'remote' });
        }
        startEngine();
        const snapshot = () => ({ session:store.sessions.getSession(session.id), rows:store.messages.getAllMessages(session.id) });
        async function command(input) {
            if (input.kind === 'init') {
                session=engine.getOrCreateSession('r1-session', input.metadata, null, 'default');
                engine.handleSessionAlive({ sid:session.id, time:Date.now(), mode:'remote' });
                for (const [role,localId] of [['user','one'],['agent',null],['user','two'],['agent',null]]) {
                    store.messages.addMessage(session.id,{role,content:'synthetic'},localId??undefined);
                    if (localId) store.messages.markMessagesInvoked(session.id,[localId],Date.now());
                }
                return snapshot();
            }
            if (input.kind === 'snapshot') return snapshot();
            if (input.kind === 'restart') { engine.stop(); startEngine(); return snapshot(); }
            if (input.kind === 'reserve') {
                let dispatch; const received=new Promise(resolve => { dispatch=resolve; });
                const chosen=engine;
                chosen.rpcGateway.rewindConversation=async (_id, request) => {
                    dispatch(request.opencodeRewind);
                    return await new Promise(resolve => pending.set(request.opencodeRewind.operationId,resolve));
                };
                void chosen.rewindConversation(session.id,'default',input.localId).catch(error => send({event:'hub-error',error:String(error)}));
                return await received;
            }
            if (input.kind === 'answer') { const resolve=pending.get(input.operationId); if (!resolve) throw new Error('missing RPC');
                pending.delete(input.operationId); resolve({success:false,outcome:'unknown',error:'synthetic busy or lost response'}); return snapshot(); }
            if (input.kind === 'report') {
                const current=store.sessions.getSession(session.id);
                if (input.advanceVersion) {
                    store.sessions.updateSessionMetadata(session.id, { ...current.metadata, name: 'concurrent update' }, current.metadataVersion, 'default');
                }
                const version=input.expectedVersion ?? current.metadataVersion;
                const operation=engine.reportOpenCodeRewind(session.id,'default',input.report,version);
                return {operation,...snapshot()};
            }
            if (input.kind === 'send-message') {
                delivery = undefined;
                await engine.sendMessage(session.id, { text: input.text, localId: input.localId });
                return delivery?.body.message;
            }
            if (input.kind === 'close') {
                for (const resolve of pending.values()) resolve({success:false});
                for (const item of engines) item.stop(); store.close(); setTimeout(() => process.exit(0),0); return {};
            }
            throw new Error('unknown command');
        }
        createInterface({input:process.stdin}).on('line', line => {
            const input=JSON.parse(line);
            Promise.resolve().then(() => command(input)).then(result => send({id:input.id,result}), error => send({id:input.id,error:String(error)}));
        });
    `;
    const child = spawn('bun', ['--eval', source], {
        cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: process.env.HOME, REWIND_TEST_DB: database }, stdio: ['pipe', 'pipe', 'pipe']
    });
    let sequence = 0; let buffered = ''; let stderr = '';
    const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    child.stderr.on('data', data => { stderr += String(data); });
    child.stdin.on('error', () => {});
    child.stdout.on('data', data => {
        buffered += String(data);
        for (;;) {
            const newline = buffered.indexOf('\n'); if (newline < 0) break;
            const line = buffered.slice(0, newline); buffered = buffered.slice(newline + 1);
            if (!line.startsWith('@@')) continue;
            const message = JSON.parse(line.slice(2));
            if (message.event === 'hub-error') continue;
            const waiter = waiting.get(message.id); if (!waiter) continue;
            waiting.delete(message.id);
            if (message.error) waiter.reject(new Error(message.error)); else waiter.resolve(message.result);
        }
    });
    child.on('exit', code => { for (const waiter of waiting.values()) waiter.reject(new Error(`Hub fixture exited ${code}: ${stderr}`)); waiting.clear(); });
    const call = (kind: string, data: Record<string, unknown> = {}): Promise<any> => new Promise((resolve, reject) => {
        const id = ++sequence; waiting.set(id, { resolve, reject }); child.stdin.write(JSON.stringify({ id, kind, ...data }) + '\n');
    });
    return { call, close: async () => { await call('close'); } };
}

function createMode(model?: string): OpencodeMode {
    return {
        permissionMode: 'default' as PermissionMode,
        model
    };
}

function createPlanMode(model?: string): OpencodeMode {
    return {
        permissionMode: 'plan' as PermissionMode,
        model
    };
}

function createModeWithEffort(model: string | undefined, modelReasoningEffort: string | null): OpencodeMode {
    return {
        permissionMode: 'default' as PermissionMode,
        model,
        modelReasoningEffort
    };
}

function createResetMode(): OpencodeMode {
    return {
        permissionMode: 'default' as PermissionMode,
        model: null
    };
}

function createSessionStub(
    items: Array<{ message: string; mode: OpencodeMode; localId?: string }>,
    opts: { keepOpen?: boolean } = {}
) {
    const queue = new MessageQueue2<OpencodeMode>((mode) => JSON.stringify(mode));
    items.forEach(({ message, mode, localId }, index) => {
        if (index === 0 && items.length > 1) {
            queue.pushIsolateAndClear(message, mode, localId);
        } else {
            queue.push(message, mode, localId);
        }
    });
    // A test simulating a message arriving mid-run (e.g. /compact reaching
    // the queue while an earlier item is still executing) needs to push to
    // this queue after createSessionStub returns, so it can't be closed yet.
    if (!opts.keepOpen) {
        queue.close();
    }

    const sessionEvents: Array<{ type: string; [key: string]: unknown }> = [];
    const sentAgentMessages: unknown[] = [];
    const deliveryEvents: string[] = [];
    const claudeSessionMessages: unknown[] = [];
    const rpcHandlers = new Map<string, (params: unknown) => unknown>();
    const setModelReasoningEffort = vi.fn();
    const setModel = vi.fn((model: string | null) => {
        session.model = model;
    });
    const pushKeepAlive = vi.fn();
    const emitMessagesConsumedCalls: Array<{ localIds: string[]; options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean } }> = [];
    const thinkingChangeCalls: boolean[] = [];
    const steerIndeterminateCalls: string[][] = [];
    const agentState: Record<string, unknown> = {};
    const steeringActiveCalls: boolean[] = [];
    const steerStateImpl = vi.fn(async (localIds: string[], state: 'queued' | 'dispatching') => {
        harness.steerStateCalls.push({ localIds, state });
        if (harness.deferSteerState) {
            await harness.deferSteerState;
        }
        return harness.steerStateResult;
    });

    const client = {
        sessionId: `entry-fixture-${crypto.randomUUID()}`,
        on: vi.fn(),
        off: vi.fn(),
        flushMetadata: async () => true,
        async readRewindMetadata() {
            const refresh = (client as unknown as { refreshMetadata?: () => Promise<boolean> }).refreshMetadata;
            if (refresh && !await refresh()) return null;
            return { metadata: { ...harness.clientMetadata, opencodeSessionId: harness.clientMetadata?.opencodeSessionId ?? session.sessionId ?? 'acp-session-1' }, version: 1 };
        },
        async reportOpenCodeRewind(report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> {
            return report.operation;
        },
        getMetadata() {
            return harness.clientMetadata;
        },
        updateMetadata(handler: (metadata: Record<string, unknown>) => Record<string, unknown>) {
            const next = handler(harness.clientMetadata ?? {});
            harness.clientMetadata = { ...harness.clientMetadata, ...next };
            harness.metadataUpdates.push(next);
        },
        rpcHandlerManager: {
            registerHandler(method: string, handler: (params: unknown) => unknown) {
                rpcHandlers.set(method, handler);
            }
        },
        sendAgentMessage(message: unknown) { sentAgentMessages.push(message); },
        sendClaudeSessionMessage(message: unknown) {
            claudeSessionMessages.push(message);
        },
        sendUserMessage(_text: string) {},
        sendSessionEvent(event: { type: string; [key: string]: unknown }) {
            sessionEvents.push(event);
            deliveryEvents.push('ready');
        },
        emitMessagesConsumed(localIds: string[], options?: { clearQueuedThinkingGrace?: boolean; steered?: boolean }) {
            emitMessagesConsumedCalls.push({ localIds, options });
        },
        emitSteerIndeterminate(localIds: string[]) {
            steerIndeterminateCalls.push(localIds);
        },
        updateAgentState(handler: (state: Record<string, unknown>) => Record<string, unknown>) {
            Object.assign(agentState, handler(agentState));
            steeringActiveCalls.push(Boolean(agentState.steeringActive));
        },
        setSteerDeliveryState: steerStateImpl
    };

    const killHandlers: Array<() => void | Promise<void>> = [];
    const session = {
        path: '/tmp/hapi-opencode-test',
        logPath: '/tmp/hapi-opencode-test/test.log',
        client,
        queue,
        sessionId: null as string | null,
        thinking: false,
        model: null as string | null,
        getPermissionMode() {
            return 'default' as const;
        },
        getModel() {
            return session.model;
        },
        setModel,
        setModelReasoningEffort,
        pushKeepAlive,
        onThinkingChange(thinking: boolean) {
            session.thinking = thinking;
            thinkingChangeCalls.push(thinking);
        },
        onSessionFound(id: string) {
            session.sessionId = id;
        },
        sendAgentMessage(message: unknown) {
            sentAgentMessages.push(message);
            deliveryEvents.push('agent');
        },
        sendSessionEvent(event: { type: string; [key: string]: unknown }) {
            client.sendSessionEvent(event);
        },
        sendUserMessage(_text: string) {},
        setKillHandler(handler: () => void | Promise<void>) {
            killHandlers.push(handler);
        }
    };

    return { killHandlers, session, sessionEvents, sentAgentMessages, deliveryEvents, agentMessages: sentAgentMessages, claudeSessionMessages, rpcHandlers, setModel, setModelReasoningEffort, pushKeepAlive, emitMessagesConsumedCalls, thinkingChangeCalls, steeringActiveCalls, steerIndeterminateCalls, steerStateImpl };

}

function createCompactMode(model?: string): OpencodeMode {
    return {
        permissionMode: 'default' as PermissionMode,
        model,
        operation: 'compact'
    };
}

function createClearMode(): OpencodeMode {
    return {
        permissionMode: 'default' as PermissionMode,
        operation: 'clear'
    };
}

afterEach(async () => {
    harness.transcriptFetchImpl = null;
    harness.setModelArgs = [];
    harness.setConfigOptionArgs = [];
    harness.promptCount = 0;
    harness.promptContents = [];
    harness.refreshSessionInfoCalls = [];
    harness.bridgeOptions = null;
    harness.events = [];
    harness.cleanupEvents = [];
    harness.setModelImpl = null;
    harness.setConfigOptionImpl = null;
    harness.thoughtLevelOption = null;
    harness.thoughtLevelLookups = [];
    harness.stderrHandler = null;
    harness.servePid = null;
    harness.servePidCalls = [];
    harness.hangPrompt = false;
    harness.resolvePrompt = null;
    harness.cancelPrompt.mockClear();
    compactHarness.calls = [];
    compactHarness.v2Calls = [];
    compactHarness.v2VerifyCalls = [];
    compactHarness.v2VerifyResult = { status: 'success', text: 'v2 summary text' };
    compactHarness.triggerImpl = null;
    compactHarness.pollImpl = null;
    compactHarness.operationEvents = [];
    compactHarness.result = { ok: true };
    compactHarness.markerSnapshotCalls = [];
    compactHarness.markerSnapshot = { markerIds: ['before-this-request'] };
    compactHarness.snapshotImpl = null;
    compactHarness.resultCalls = [];
    compactHarness.compactionResult = { status: 'success', text: '## Objective\n- Did the thing' };
    compactHarness.triggerImpl = null;
    compactHarness.resultImpl = null;
    harness.promptImpl = null;
    harness.beforePromptShouldSend = null;
    harness.promptOnMessage = null;
    harness.sessionModelsMetadata = undefined;
    harness.cancelPromptImpl = null;
    harness.newSessionImpl = null;
    harness.loadSessionImpl = null;
    harness.clientMetadata = undefined;
    harness.metadataUpdates.length = 0;
    harness.disconnectImpl = null;
    harness.permissionCancelError = null;
    harness.permissionCancelReasons = [];
    harness.serverStopError = null;
    harness.eventStreamOptions = [];
    harness.eventStreamCloseCount = 0;
    roundSummaryHarness.snapshotCalls = [];
    roundSummaryHarness.summaryCalls = [];
    roundSummaryHarness.snapshot = { messageIds: [] };
    roundSummaryHarness.snapshotImpl = null;
    roundSummaryHarness.summary = {
        usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        modelUsage: { 'openai/gpt-5.4': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
        numTurns: 1,
        durationMs: 10
    };
    roundSummaryHarness.summaryImpl = null;
    harness.softSteerCalls = [];
    harness.softSteerDispatchError = null;
    harness.deferSoftSteerDispatch = null;
    harness.deferSoftSteer = null;
    harness.softSteerThrow = null;
    harness.deferSteerState = null;
    harness.steerStateCalls = [];
    harness.steerStateResult = true;
    harness.promptGeneration = 1;
    harness.abortSoftSteersCalls = 0;
    harness.promptRequestInFlight = null;
    harness.detectedVersion = null;
    harness.detectedRelease = null;
    harness.backendAgentVersion = undefined;
    harness.recoverChildExit = false;
    harness.exitListener = null;
    harness.verifyTerminationResult = true;
    harness.hasWriterCapture = true;
    harness.discoverV2Rest = true;
    harness.advertisesCompact = true;
    harness.commandCatalogPending = false;
    harness.onAvailableCommandsUpdate = null;
    harness.loopbackListeners = [];
    harness.discoveredPort = null;
    harness.discoveredPassword = null;
    harness.backendPid = 4242;
    harness.createBackendArgs = [];
    harness.createdBackends = [];
    harness.v2DiscoveryCalls = [];
    harness.v2PasswordCalls = [];
    inkHarness.lastRenderProps = null;
    const backendModule = await import('./utils/opencodeBackend');
    const backendModuleFns = backendModule as unknown as Record<string, ReturnType<typeof vi.fn>>;
    for (const name of ['createOpencodeBackend', 'detectOpencodeFlavorVersion', 'discoverOpencodeV2RestPort', 'listLoopbackListeners']) {
        backendModuleFns[name]?.mockClear();
    }
});


describe('opencodeRemoteLauncher inline model switch', () => {

    it('holds the fork busy guard across an in-flight batch', async () => {
        let resolvePrompt: (() => void) | null = null;
        harness.promptImpl = () => new Promise<void>((resolve) => {
            resolvePrompt = resolve;
        });
        const { session, rpcHandlers } = createSessionStub([
            { message: 'in-flight prompt', mode: createMode() }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never);
        while (!harness.events.includes('prompt:start')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const forkHandler = rpcHandlers.get('fork-conversation');
        expect(forkHandler).toBeDefined();
        await expect(forkHandler!({})).rejects.toThrow('Session is busy');

        // The guard releases once the batch settles; the subsequent rejection
        // comes from the fork path itself (teardown keeps busy set and marks
        // the capability withdrawn, so either fence may fire first).
        resolvePrompt!();
        await launcherPromise;
        await expect(forkHandler!({})).rejects.toThrow(/Session is busy|not supported/);
        const backendModule = await import('./utils/opencodeBackend');
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it.each(['idle', 'active'] as const)('recovers a real Hub reservation whose RPC was dropped before this wrapper saw it (%s)', async runtime => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const hub = createRewindHubProcess(); const gate = new OpenCodeRuntimeGate();
        const rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }, { id: 'a2', type: 'assistant', text: 'answer two' }];
        const initial = await hub.call('init', { metadata: { path: '/tmp/hapi-opencode-test', host: 'fixture', flavor: 'opencode',
            opencodeSessionId: 'acp-session-1', opencodeWorkerId: gate.workerId,
            opencodeWorkerProcess: { workerId: gate.workerId, pid: process.pid, startMarker: getProcessStartMarker(process.pid)! },
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1', 'u2'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0, two: 1 }, capabilities: { conversationHistory: { rewindToMessage: true } } } });
        harness.clientMetadata = initial.session.metadata;
        let mutations = 0; let reports = 0; let connected: (() => void) | undefined;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.endsWith('/revert/stage') || url.endsWith('/revert/commit')) { mutations++; return Response.json({}); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        Object.assign(session.client, { sessionId: initial.session.id, flushMetadata: async () => true, flush: async () => true,
            refreshMetadata: async () => { const snapshot = await hub.call('snapshot'); harness.clientMetadata = snapshot.session.metadata; return true; },
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connected') connected = handler; }), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                reports++; const result = await hub.call('report', { report }); harness.clientMetadata = result.session.metadata; return result.operation;
            } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let releaseActive: (() => void) | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.get('rewind-conversation')).toBeTypeOf('function'));
            // The initial entry fence opens only after the first reconciliation
            // settles, which can trail the handler registration.
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            if (runtime === 'active') releaseActive = gate.enterRuntime();
            const operation: OpenCodeRewindOperation = await hub.call('reserve', { localId: 'two' });
            await hub.call('answer', { operationId: operation.operationId });
            expect((await hub.call('snapshot')).session.metadata.opencodeRewind).toMatchObject({ operationId: operation.operationId, phase: 'reserved' });
            expect(connected).toBeTypeOf('function'); connected!();
            expect.soft(gate.isBlocked()).toBe(true);
            if (releaseActive) {
                await new Promise<void>(resolve => setImmediate(resolve));
                expect(reports).toBe(0); expect(mutations).toBe(0);
                releaseActive();
            }
            await vi.waitFor(async () => expect((await hub.call('snapshot')).session.metadata.opencodeRewind)
                .toMatchObject({ operationId: operation.operationId, phase: 'rejected' }));
            expect(reports).toBe(1); expect(mutations).toBe(0);
            // Hub records the rejection before the entry reconciliation finishes
            // its final verification and releases the fence.
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
        } finally { releaseActive?.(); gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore(); await hub.close(); }
    });

    it('admits one queued input after initial metadata failure recovers to a verified no-operation state', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' }];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const gate = new OpenCodeRuntimeGate(); const { session } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let connected: (() => void) | undefined; let refreshes = 0;
        Object.assign(session.client, { sessionId: `no-op-reconnect-${Date.now()}`, flushMetadata: async () => true, flush: async () => true,
            refreshMetadata: async () => ++refreshes > 1,
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connected') connected = handler; }), off: vi.fn(),
            reportOpenCodeRewind: async () => { throw new Error('no rewind report expected'); } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(connected).toBeTypeOf('function'));
            await vi.waitFor(() => expect(refreshes).toBeGreaterThan(0));
            expect(gate.isBlocked()).toBe(true);
            session.queue.push('ordinary input', createMode(), 'ordinary');
            expect(harness.promptCount).toBe(0); connected!();
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(gate.isBlocked()).toBe(false);
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(harness.promptCount).toBe(1);
        } finally { gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore(); }
    });

    it('registers the rewind handler and keeps forks enabled when reconnect recovery succeeds after a failed startup flush', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' }];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const gate = new OpenCodeRuntimeGate(); const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let connected: (() => void) | undefined; let refreshes = 0; let flushes = 0; let reconnected = false;
        Object.assign(session.client, { sessionId: `rewind-register-reconnect-${Date.now()}`, flush: async () => true,
            flushMetadata: async () => { flushes++; return reconnected; },
            refreshMetadata: async () => ++refreshes > 1,
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connected') connected = handler; }), off: vi.fn(),
            reportOpenCodeRewind: async () => { throw new Error('no rewind report expected'); } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(connected).toBeTypeOf('function'));
            await vi.waitFor(() => expect(flushes).toBeGreaterThan(0));
            // The startup flush failed while the entry fence is still held, so
            // forks must not be disabled yet and the handler stays unregistered.
            expect(gate.isBlocked()).toBe(true);
            expect(rpcHandlers.has('rewind-conversation')).toBe(false);
            reconnected = true; connected!();
            await vi.waitFor(() => expect(rpcHandlers.get('rewind-conversation')).toBeTypeOf('function'));
            expect(gate.isBlocked()).toBe(false);
        } finally { gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore(); }
    });

    it.each(['unavailable', 'native-mismatch', 'corrupt-journal', 'unfinished-journal'] as const)(
        'keeps reconnect admission fenced and does not spin for %s', async problem => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        let dequeuedRelease: (() => void) | undefined; const acknowledged: string[] = [];
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        session.queue.onBatchConsumed = ids => acknowledged.push(...ids);
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const release = dequeuedRelease; dequeuedRelease = undefined; return release; } });
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        let fault = false; let reads = 0;
        const directory = join(configuration.happyHomeDir, 'opencode-rewind', hashObject(session.client.sessionId));
        const operation = { nativeSessionId: 'acp-session-1' };
        const writeJournal = (phase: 'prepared' | 'finalized') => {
            mkdirSync(directory, { recursive: true });
            const backupPath = join(directory, 'entry-test-backup.json');
            writeFileSync(backupPath, JSON.stringify({ info: { id: 'acp-session-1' }, messages: [] }));
            writeFileSync(join(directory, 'intent.json'), JSON.stringify({ operation, phase, backupPath,
                source: [], prefix: [], sourceHash: hashObject([]), prefixHash: hashObject([]),
                ownerWorkerId: 'fixture', pendingRequest: false }));
        };
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => {
                if (event === 'connection-start') start = handler;
                if (event === 'connected') connected = handler;
            }),
            readRewindMetadata: async () => {
                reads++;
                if (fault && problem === 'unavailable') return null;
                return { metadata: { ...harness.clientMetadata,
                    opencodeSessionId: fault && problem === 'native-mismatch' ? 'wrong-native' : 'acp-session-1' }, version: 1 };
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            if (problem === 'corrupt-journal') {
                mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, 'intent.json'), '{');
            }
            if (problem === 'unfinished-journal') writeJournal('prepared');
            fault = true; start!();
            expect(gate.isBlocked()).toBe(true);
            if (problem === 'unavailable') {
                await rpcHandlers.get('abort')!({});
                expect(harness.cancelPrompt).not.toHaveBeenCalled();
            }
            session.queue.push('held input', createMode(), 'held');
            const beforeReads = reads;
            connected!();
            await vi.waitFor(() => expect(reads).toBeGreaterThan(beforeReads));
            const stoppedAt = reads;
            await new Promise<void>(resolve => setTimeout(resolve, 30));
            expect(reads).toBe(stoppedAt);
            expect(gate.isBlocked()).toBe(true);
            expect(harness.promptCount).toBe(0);
            expect(acknowledged).toEqual([]);
            fault = false;
            if (problem === 'corrupt-journal' || problem === 'unfinished-journal') writeJournal('finalized');
            connected!();
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(acknowledged).toEqual(['held']);
        } finally { session.queue.close(); await launcher; }
    });

    it('retries a transient entry failure while connected and admits exactly one queued prompt', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        let dequeuedRelease: (() => void) | undefined; const acknowledged: string[] = [];
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        session.queue.onBatchConsumed = ids => acknowledged.push(...ids);
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const release = dequeuedRelease; dequeuedRelease = undefined; return release; } });
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        let reads = 0; let failNextRead = false;
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => {
                if (event === 'connection-start') start = handler;
                if (event === 'connected') connected = handler;
            }),
            readRewindMetadata: async () => {
                reads++;
                if (failNextRead) { failNextRead = false; return null; }
                return { metadata: { ...harness.clientMetadata }, version: 1 };
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            start!();
            expect(gate.isBlocked()).toBe(true);
            session.queue.push('queued input', createMode(), 'queued');
            const beforeReads = reads;
            failNextRead = true;
            connected!();
            await vi.waitFor(() => expect(reads).toBeGreaterThan(beforeReads));
            // The only connected event of this test already fired: the transient
            // failure must recover through the scheduled retry, not a reconnect.
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false), { timeout: 5000 });
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(acknowledged).toEqual(['queued']);
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(harness.promptCount).toBe(1);
        } finally { session.queue.close(); await launcher; }
    });

    it('retries admission when the initial metadata read fails on an already-connected socket', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        let dequeuedRelease: (() => void) | undefined; const acknowledged: string[] = [];
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        session.queue.onBatchConsumed = ids => acknowledged.push(...ids);
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const release = dequeuedRelease; dequeuedRelease = undefined; return release; } });
        let reads = 0;
        Object.assign(session.client, {
            // The socket is already live: no later 'connected' event will fire.
            isActive: () => true,
            readRewindMetadata: async () => {
                reads++;
                if (reads === 1) return null;
                return { metadata: { ...harness.clientMetadata }, version: 1 };
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            expect(reads).toBe(1);
            expect(gate.isBlocked()).toBe(true);
            session.queue.push('queued input', createMode(), 'queued');
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false), { timeout: 5000 });
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(acknowledged).toEqual(['queued']);
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(harness.promptCount).toBe(1);
        } finally { session.queue.close(); await launcher; }
    });

    it('does not wait for an unrelated active turn when reconnect proves a genuine no-op', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        Object.assign(session.client, { on: vi.fn((event: string, handler: () => void) => {
            if (event === 'connection-start') start = handler;
            if (event === 'connected') connected = handler;
        }) });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let finish: (() => void) | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            finish = gate.enterRuntime(); start!();
            expect(() => gate.enterRuntime()).toThrow('pending reconciliation');
            await rpcHandlers.get('abort')!({});
            expect(harness.cancelPrompt).toHaveBeenCalledOnce();
            connected!();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            expect(gate.isRuntimeActive()).toBe(true);
        } finally { finish?.(); session.queue.close(); await launcher; }
    });

    it('keeps the checkpoint of a prompt that completes while reconnect verification is delayed', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const rows: Array<{ id: string; type: string; text: string }> = [
            { id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' }];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0 }, capabilities: { conversationHistory: { rewindToMessage: true } } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const gate = new OpenCodeRuntimeGate();
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let dequeuedRelease: (() => void) | undefined;
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const release = dequeuedRelease; dequeuedRelease = undefined; return release; } });
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        let promptRelease!: () => void; let reads = -1; let heldReadEntered = false; let releaseHeldRead!: () => void;
        const promptHeld = new Promise<void>(resolve => { promptRelease = resolve; });
        const heldRead = new Promise<void>(resolve => { releaseHeldRead = resolve; });
        harness.promptImpl = () => promptHeld;
        const readMetadata = session.client.readRewindMetadata.bind(session.client);
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => {
                if (event === 'connection-start') start = handler;
                if (event === 'connected') connected = handler;
            }),
            // The second read of an entry pass is the confirmation snapshot:
            // hold it so the admitted prompt can finish while the fence is up.
            readRewindMetadata: async () => {
                if (reads >= 0 && ++reads === 2) { heldReadEntered = true; await heldRead; }
                return readMetadata();
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            session.queue.push('two', createMode(), 'two');
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(gate.isRuntimeActive()).toBe(true);
            reads = 0; start!(); connected!();
            await vi.waitFor(() => expect(heldReadEntered).toBe(true));
            // The admitted prompt completes while reconnect still holds the fence.
            rows.push({ id: 'u2', type: 'user', text: 'two' }, { id: 'a2', type: 'assistant', text: 'answer two' });
            promptRelease();
            await vi.waitFor(() => expect(gate.isRuntimeActive()).toBe(false));
            expect(gate.isBlocked()).toBe(true);
            releaseHeldRead();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            await new Promise<void>(resolve => setTimeout(resolve, 50));
            const metadata = harness.clientMetadata as Record<string, any>;
            expect(metadata.conversationHistoryDiverged).toBeUndefined();
            expect(metadata.opencodeHistoryCheckpoint?.userMessageIds).toEqual(['u1', 'u2']);
            expect(metadata.conversationHistoryIndexes).toEqual({ one: 0, two: 1 });
            expect(metadata.capabilities?.conversationHistory).toBeDefined();
        } finally {
            promptRelease(); releaseHeldRead(); harness.promptImpl = null;
            gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore();
        }
    });

    it('preserves the saved checkpoint when the entry confirmation read fails before the first restore', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const rows: Array<{ id: string; type: string; text: string }> = [
            { id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' }];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0 }, capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        const gate = new OpenCodeRuntimeGate();
        let reads = 0;
        const readMetadata = session.client.readRewindMetadata.bind(session.client);
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => { void event; void handler; }),
            readRewindMetadata: async () => {
                reads++;
                // The initial entry's confirmation read fails once: the in-memory
                // checkpoint has not been restored yet when the failure publishes.
                if (reads === 3) throw new Error('metadata read failed');
                return readMetadata();
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true), { timeout: 8000 });
            // The retried entry pass settled (its snapshot and confirmation reads ran).
            await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(5), { timeout: 8000 });
            // The next prompt must verify the restored persisted history against
            // the native transcript instead of marking it as unobserved growth.
            let promptRelease!: () => void;
            const promptHeld = new Promise<void>(resolve => { promptRelease = resolve; });
            harness.promptImpl = () => promptHeld;
            session.queue.push('two', createMode(), 'two');
            await vi.waitFor(() => expect(harness.promptCount).toBe(1), { timeout: 8000 });
            rows.push({ id: 'u2', type: 'user', text: 'two' }, { id: 'a2', type: 'assistant', text: 'answer two' });
            promptRelease();
            const metadata = () => harness.clientMetadata as Record<string, any>;
            await vi.waitFor(() => {
                expect(metadata().opencodeHistoryCheckpoint?.userMessageIds).toEqual(['u1', 'u2']);
                expect(metadata().conversationHistoryIndexes).toEqual({ one: 0, two: 1 });
            }, { timeout: 8000 });
            expect(metadata().conversationHistoryDiverged).toBeUndefined();
            expect(metadata().capabilities?.conversationHistory?.forkCurrent).toBe(true);
        } finally {
            harness.promptImpl = null;
            session.queue.close(); await launcher; fetchSpy.mockRestore();
        }
    }, 15000);

    it('holds real Hub pending recovery until an entry-time Stop and reset settle', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const hub = createRewindHubProcess(); const gate = new OpenCodeRuntimeGate();
        const rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }, { id: 'a2', type: 'assistant', text: 'answer two' }];
        const initial = await hub.call('init', { metadata: { path: '/tmp/hapi-opencode-test', host: 'fixture', flavor: 'opencode',
            opencodeSessionId: 'acp-session-1', opencodeWorkerId: gate.workerId,
            opencodeWorkerProcess: { workerId: gate.workerId, pid: process.pid, startMarker: getProcessStartMarker(process.pid)! },
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1', 'u2'], localMessageIds: [] },
            conversationHistoryIndexes: { one: 0, two: 1 }, capabilities: { conversationHistory: { rewindToMessage: true } } } });
        harness.clientMetadata = initial.session.metadata;
        let cancelEntered = false; let releaseCancel!: () => void;
        const heldCancel = new Promise<void>(resolve => { releaseCancel = resolve; });
        harness.cancelPromptImpl = async () => { cancelEntered = true; await heldCancel; };
        let reportStarted = false; let releaseReport!: () => void; let reports = 0; let mutations = 0;
        const heldReport = new Promise<void>(resolve => { releaseReport = resolve; });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.endsWith('/revert/stage') || url.endsWith('/revert/commit')) { mutations++; return Response.json({}); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        let dequeuedRelease: (() => void) | undefined; const acknowledged: string[] = [];
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        session.queue.onBatchConsumed = ids => acknowledged.push(...ids);
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const result = dequeuedRelease; dequeuedRelease = undefined; return result; } });
        Object.assign(session.client, { sessionId: initial.session.id, flushMetadata: async () => true, flush: async () => true,
            refreshMetadata: async () => { harness.clientMetadata = (await hub.call('snapshot')).session.metadata; return true; },
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connection-start') start = handler; if (event === 'connected') connected = handler; }), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                reports++; reportStarted = true; await heldReport;
                const result = await hub.call('report', { report }); harness.clientMetadata = result.session.metadata; return result.operation;
            } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let releaseOriginal: (() => void) | undefined; let stop: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('rewind-conversation')).toBe(true));
            releaseOriginal = gate.enterRuntime(); start!();
            stop = Promise.resolve(rpcHandlers.get('abort')!({}));
            await vi.waitFor(() => expect(cancelEntered).toBe(true));
            const operation: OpenCodeRewindOperation = await hub.call('reserve', { localId: 'two' });
            await hub.call('answer', { operationId: operation.operationId });
            connected!(); releaseOriginal(); releaseOriginal = undefined;
            await new Promise<void>(resolve => setTimeout(resolve, 60));
            expect(reportStarted).toBe(false); expect(reports).toBe(0); expect(mutations).toBe(0);
            expect(gate.isBlocked()).toBe(true); expect(() => gate.enterRuntime()).toThrow('reconciliation');
            expect((await hub.call('snapshot')).session.metadata.opencodeRewind.phase).toBe('reserved');
            releaseCancel(); await stop;
            await vi.waitFor(() => expect(reportStarted).toBe(true));
            session.queue.push('after stop', createMode(), 'after-stop');
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(acknowledged).toEqual([]); expect(harness.promptCount).toBe(0); expect(gate.isBlocked()).toBe(true);
            releaseReport();
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(acknowledged).toEqual(['after-stop']); expect(reports).toBe(1); expect(mutations).toBe(0);
            expect((await hub.call('snapshot')).session.metadata.opencodeRewind.phase).toBe('rejected');
        } finally {
            releaseOriginal?.(); releaseCancel(); releaseReport(); await stop?.catch(() => {});
            gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore(); await hub.close(); harness.cancelPromptImpl = null;
        }
    });

    it('keeps a verified no-op fenced until a held Stop settles, then admits preserved input with the next one', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        let cancelEntered = false; let cancellationSettled = false; let releaseCancel!: () => void;
        let confirmationHeld = false; let releaseConfirmation!: () => void;
        const heldCancel = new Promise<void>(resolve => { releaseCancel = resolve; });
        const heldConfirmation = new Promise<void>(resolve => { releaseConfirmation = resolve; });
        harness.cancelPromptImpl = async () => { cancelEntered = true; await heldCancel; cancellationSettled = true; };
        let dequeuedRelease: (() => void) | undefined; const acknowledged: string[] = [];
        session.queue.beforeDequeue = () => { dequeuedRelease = gate.enterRuntime(); };
        session.queue.onBatchConsumed = ids => acknowledged.push(...ids);
        Object.assign(session, { takeDequeuedRuntimeRelease: () => { const result = dequeuedRelease; dequeuedRelease = undefined; return result; } });
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connection-start') start = handler; if (event === 'connected') connected = handler; }),
            readRewindMetadata: async () => {
                if (cancellationSettled) { confirmationHeld = true; await heldConfirmation; }
                return { metadata: { ...harness.clientMetadata }, version: 1 };
            }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let original: (() => void) | undefined; let stopping: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('abort')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            original = gate.enterRuntime(); start!(); stopping = Promise.resolve(rpcHandlers.get('abort')!({}));
            await vi.waitFor(() => expect(cancelEntered).toBe(true));
            original(); original = undefined; connected!();
            session.queue.push('before reset', createMode(), 'preserved-before-reset');
            await new Promise<void>(resolve => setTimeout(resolve, 60));
            expect(gate.isBlocked()).toBe(true); expect(() => gate.enterRuntime()).toThrow('reconciliation');
            expect(harness.promptCount).toBe(0); expect(acknowledged).toEqual([]); expect(session.queue.size()).toBe(1);
            releaseCancel(); await stopping;
            // A plain Stop preserves the entry-queued input; it runs together
            // with the next admission once the entry confirmation releases
            // the fence.
            expect(session.queue.size()).toBe(1);
            await vi.waitFor(() => expect(confirmationHeld).toBe(true));
            session.queue.push('after reset', createMode(), 'after-reset');
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(acknowledged).toEqual([]); expect(harness.promptCount).toBe(0); expect(gate.isBlocked()).toBe(true);
            releaseConfirmation(); await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(acknowledged).toEqual(['preserved-before-reset', 'after-reset']);
        } finally {
            original?.(); releaseCancel(); releaseConfirmation(); await stopping?.catch(() => {});
            session.queue.close(); await launcher; harness.cancelPromptImpl = null;
        }
    });

    it.each(['v1', 'v2'] as const)('counts an entry-time %s Stop through deferred cancellation', async version => {
        harness.detectedVersion = version;
        if (version === 'v2') { harness.discoveredPort = 41234; harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid; }
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            return Response.json({ data: { id: 'acp-session-1' }, paths: {} });
        });
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        Object.assign(session.client, { on: vi.fn((event: string, handler: () => void) => {
            if (event === 'connection-start') start = handler; if (event === 'connected') connected = handler;
        }) });
        let entered = false; let resume!: () => void;
        const held = new Promise<void>(resolve => { resume = resolve; });
        harness.cancelPromptImpl = async () => { entered = true; await held; };
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let original: (() => void) | undefined; let stopping: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('abort')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            original = gate.enterRuntime(); start!();
            stopping = Promise.resolve(rpcHandlers.get('abort')!({}));
            await vi.waitFor(() => expect(entered).toBe(true));
            original(); original = undefined;
            let idle = false; const waiting = gate.waitUntilIdle().then(() => { idle = true; });
            await new Promise<void>(resolve => setImmediate(resolve)); expect(idle).toBe(false);
            resume(); await stopping; await waiting; expect(idle).toBe(true);
        } finally {
            original?.(); resume(); await stopping?.catch(() => {}); connected?.();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            session.queue.close(); await launcher; harness.cancelPromptImpl = null; fetchSpy.mockRestore();
        }
    });

    it.each(['v1', 'v2'] as const)('does not issue a native cancel for an idle entry-time %s Stop', async version => {
        harness.detectedVersion = version;
        if (version === 'v2') { harness.discoveredPort = 41234; harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid; }
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            return Response.json({ data: { id: 'acp-session-1' }, paths: {} });
        });
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        Object.assign(session.client, { on: vi.fn((event: string, handler: () => void) => {
            if (event === 'connection-start') start = handler; if (event === 'connected') connected = handler;
        }) });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('abort')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            start!(); await rpcHandlers.get('abort')!({});
            expect(harness.cancelPrompt).not.toHaveBeenCalled();
            await gate.waitUntilIdle(); expect(gate.isBlocked()).toBe(true);
        } finally {
            connected?.(); await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            session.queue.close(); await launcher; fetchSpy.mockRestore();
        }
    });

    it.each(['v1', 'v2'] as const)('retains %s Stop ownership through rejection without changing reset semantics', async version => {
        harness.detectedVersion = version;
        if (version === 'v2') { harness.discoveredPort = 41234; harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid; }
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            return Response.json({ data: { id: 'acp-session-1' }, paths: {} });
        });
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined;
        Object.assign(session.client, { on: vi.fn((event: string, handler: () => void) => {
            if (event === 'connection-start') start = handler; if (event === 'connected') connected = handler;
        }) });
        let entered = false; let rejectCancel!: () => void;
        const held = new Promise<void>((_resolve, reject) => { rejectCancel = () => reject(new Error('cancel failed')); });
        harness.cancelPromptImpl = async () => { entered = true; await held; };
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        const reset = vi.spyOn(session.queue, 'reset'); let original: (() => void) | undefined; let stopping: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('abort')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            harness.cleanupEvents.length = 0;
            original = gate.enterRuntime(); start!();
            stopping = Promise.resolve(rpcHandlers.get('abort')!({}));
            const rejection = expect(stopping).rejects.toThrow('cancel failed');
            await vi.waitFor(() => expect(entered).toBe(true)); original(); original = undefined;
            let idle = false; const waiting = gate.waitUntilIdle().then(() => { idle = true; });
            await new Promise<void>(resolve => setImmediate(resolve)); expect(idle).toBe(false);
            rejectCancel(); await rejection; await waiting;
            expect(idle).toBe(true); expect(reset).not.toHaveBeenCalled();
            expect(harness.cleanupEvents).not.toContain('cleanup:permission');
        } finally {
            original?.(); rejectCancel(); await stopping?.catch(() => {}); connected?.();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            session.queue.close(); await launcher; harness.cancelPromptImpl = null; fetchSpy.mockRestore();
        }
    });

    it.each(['v1', 'v2'] as const)('keeps overlapping %s Stops and switch counted until cleanup', async version => {
        harness.detectedVersion = version;
        if (version === 'v2') { harness.discoveredPort = 41234; harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid; }
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            return Response.json({ data: { id: 'acp-session-1' }, paths: {} });
        });
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined;
        Object.assign(session.client, { on: vi.fn((event: string, handler: () => void) => { if (event === 'connection-start') start = handler; }) });
        let cancelCalls = 0; let resume!: () => void;
        const held = new Promise<void>(resolve => { resume = resolve; });
        harness.cancelPromptImpl = async () => { cancelCalls++; await held; };
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let original: (() => void) | undefined; let first: Promise<unknown> | undefined; let second: Promise<unknown> | undefined; let switching: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('switch')).toBe(true));
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            original = gate.enterRuntime(); start!();
            first = Promise.resolve(rpcHandlers.get('abort')!({})); second = Promise.resolve(rpcHandlers.get('abort')!({}));
            await vi.waitFor(() => expect(cancelCalls).toBe(version === 'v1' ? 2 : 1));
            original(); original = undefined;
            let idle = false; const waiting = gate.waitUntilIdle().then(() => { idle = true; });
            switching = Promise.resolve(rpcHandlers.get('switch')!({}));
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(idle).toBe(false); expect(gate.isBlocked()).toBe(true);
            expect(() => gate.enterRuntime()).toThrow('reconciliation');
            resume(); await Promise.all([first, second, switching]); await waiting;
            expect(idle).toBe(true); expect(await launcher).toBe('switch');
            expect(() => gate.enterLocalRuntime(undefined)).toThrow('reconciliation');
        } finally {
            original?.(); resume(); await Promise.allSettled([first, second, switching].filter(Boolean) as Promise<unknown>[]);
            const inherited = gate.takeInitialEntryFence(); if (inherited) gate.releaseEntryFence(inherited);
            session.queue.close(); await launcher; harness.cancelPromptImpl = null; fetchSpy.mockRestore();
        }
    });

    it('defers the native identity publication until initial authority is available', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        const found = vi.spyOn(session, 'onSessionFound');
        let connected: (() => void) | undefined; let healthy = false; let reads = 0;
        Object.assign(session.client, {
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connected') connected = handler; }),
            readRewindMetadata: async () => { reads++; return healthy ? { metadata: { ...harness.clientMetadata }, version: 1 } : null; }
        });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            expect(reads).toBe(1); expect(found).not.toHaveBeenCalled(); expect(gate.isBlocked()).toBe(true);
            healthy = true; connected!();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            expect(found).toHaveBeenCalledOnce(); expect(found).toHaveBeenCalledWith('acp-session-1');
        } finally { session.queue.close(); await launcher; }
    });

    it('hands an unresolved entry fence across shutdown to a later remote owner', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const first = createSessionStub([], { keepOpen: true }); first.session.sessionId = 'acp-session-1';
        Object.assign(first.session.client, { readRewindMetadata: async () => null });
        const old = opencodeRemoteLauncher({ ...first.session, runtimeGate: gate } as never);
        await vi.waitFor(() => expect(first.rpcHandlers.has('switch')).toBe(true));
        expect(gate.isBlocked()).toBe(true);
        await first.rpcHandlers.get('switch')!({});
        expect(await old).toBe('switch');
        expect(() => gate.enterLocalRuntime(undefined)).toThrow('pending reconciliation');
        const next = createSessionStub([], { keepOpen: true }); next.session.sessionId = 'acp-session-1';
        const fresh = opencodeRemoteLauncher({ ...next.session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            next.session.queue.push('after handoff', createMode(), 'handoff');
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
        } finally { next.session.queue.close(); await fresh; }
    });

    it('does not let a disposed launcher release a successor fence after a deferred REST read', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const first = createSessionStub([], { keepOpen: true }); first.session.sessionId = 'acp-session-1';
        let connected: (() => void) | undefined; let hold = false; let resume!: () => void; let entered = false;
        Object.assign(first.session.client, {
            on: vi.fn((event: string, handler: () => void) => { if (event === 'connected') connected = handler; }),
            readRewindMetadata: async () => {
                if (hold) { entered = true; await new Promise<void>(resolve => { resume = resolve; }); }
                return { metadata: { ...harness.clientMetadata }, version: 1 };
            }
        });
        const old = opencodeRemoteLauncher({ ...first.session, runtimeGate: gate } as never);
        await vi.waitFor(() => expect(first.rpcHandlers.has('switch')).toBe(true));
        await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
        hold = true; connected!();
        await vi.waitFor(() => expect(entered).toBe(true));
        await first.rpcHandlers.get('switch')!({});
        expect(await old).toBe('switch');
        const next = createSessionStub([], { keepOpen: true }); next.session.sessionId = 'acp-session-1';
        const fresh = opencodeRemoteLauncher({ ...next.session, runtimeGate: gate } as never);
        let successor: symbol | undefined;
        try {
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            successor = gate.acquireEntryFence();
            resume(); await new Promise<void>(resolve => setImmediate(resolve));
            expect(gate.isBlocked()).toBe(true);
            gate.releaseEntryFence(successor); successor = undefined;
        } finally { resume?.(); if (successor) gate.releaseEntryFence(successor); next.session.queue.close(); await fresh; }
    });

    it('keeps a live other-worker reservation fenced without retrying until a new event', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            return Response.json({ data: { id: 'acp-session-1' }, paths: {} });
        });
        const gate = new OpenCodeRuntimeGate(); const marker = getProcessStartMarker(process.pid)!;
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'acp-session-1' };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let start: (() => void) | undefined; let connected: (() => void) | undefined; let reports = 0; let reads = 0;
        Object.assign(session.client, { flush: async () => true,
            on: vi.fn((event: string, handler: () => void) => {
                if (event === 'connection-start') start = handler;
                if (event === 'connected') connected = handler;
            }),
            readRewindMetadata: async () => { reads++; return { metadata: { ...harness.clientMetadata }, version: 1 }; },
            reportOpenCodeRewind: async (report: OpenCodeRewindReport) => {
                reports++; const rejected = { ...report.operation, phase: 'rejected' as const };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: rejected }; return rejected;
            } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('rewind-conversation')).toBe(true));
            const operation: OpenCodeRewindOperation = { operationId: 'live-foreign', nativeSessionId: 'acp-session-1', nativeMessageId: 'u1',
                workerId: 'other-worker', workerPid: process.pid, workerStartMarker: marker, requestedLocalId: 'one', cutoffSeq: 1,
                sourceEpoch: 0, sourceMaxSeq: 1, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = operation;
            start!(); const previousReads = reads; connected!();
            await vi.waitFor(() => expect(reads).toBeGreaterThan(previousReads));
            await new Promise<void>(resolve => setTimeout(resolve, 30));
            const stoppedAt = reads;
            await new Promise<void>(resolve => setTimeout(resolve, 30));
            expect(reads).toBe(stoppedAt); expect(reports).toBe(0); expect(gate.isBlocked()).toBe(true);
            expect(() => gate.enterRuntime()).toThrow('pending reconciliation');
            harness.clientMetadata!.opencodeRewind = { ...operation, operationId: 'same-worker-next', workerId: gate.workerId };
            connected!();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            expect(reports).toBe(1);
        } finally { session.queue.close(); await launcher; fetchSpy.mockRestore(); }
    });

    it.each([false, true])('drains a reconnect received while preparation is unresolved after execution settles (retry=%s)', async retry => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id),
                userMessageIds: ['u1', 'u2'], localMessageIds: [] }, conversationHistoryIndexes: { one: 0, two: 1 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1' } });
        });
        const gate = new OpenCodeRuntimeGate();
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        let connected: (() => void) | undefined;
        let failPreparation!: () => void;
        const preparation = new Promise<OpenCodeRewindOperation>((_resolve, reject) => {
            failPreparation = () => reject(new Error('prepared ACK lost'));
        });
        const reports: string[] = [];
        let rejectRecovery = retry;
        Object.assign(session.client, { sessionId: `reconnect-latched-${Date.now()}`, flushMetadata: async () => true,
            flush: async () => true, refreshMetadata: async () => true,
            on: vi.fn((event: string, listener: () => void) => { if (event === 'connected') connected = listener; }), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                reports.push(report.phase);
                if (report.phase === 'prepared') return await preparation;
                if (report.phase === 'rejected' && rejectRecovery) { rejectRecovery = false; throw new Error('synthetic recovery failure'); }
                const result = { ...report.operation, phase: report.phase === 'applied' ? 'committed' as const : report.phase };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: result };
                return result;
            } });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            const operation: OpenCodeRewindOperation = { operationId: 'latched', nativeSessionId: 'acp-session-1',
                nativeMessageId: 'u2', workerId: harness.clientMetadata!.opencodeWorkerId as string,
                workerPid: (harness.clientMetadata!.opencodeWorkerProcess as { pid: number } | undefined)?.pid ?? process.pid,
                workerStartMarker: (harness.clientMetadata!.opencodeWorkerProcess as { startMarker: string } | undefined)?.startMarker ?? getProcessStartMarker(process.pid)!,
                requestedLocalId: 'two', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 3,
                reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = operation;
            const executing = rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: operation }) as Promise<unknown>;
            await vi.waitFor(() => expect(reports).toContain('prepared'));
            expect(connected).toBeTypeOf('function'); connected!(); connected!();
            expect(gate.isBlocked()).toBe(true);
            failPreparation(); await executing;
            if (retry) {
                await vi.waitFor(() => expect(reports.filter(phase => phase === 'rejected')).toHaveLength(1));
                await new Promise<void>(resolve => setImmediate(resolve));
                expect(reports.filter(phase => phase === 'rejected')).toHaveLength(1);
                expect(gate.isBlocked()).toBe(true); connected!();
            }
            await vi.waitFor(() => expect(harness.clientMetadata?.opencodeRewind).toMatchObject({ operationId: 'latched', phase: 'rejected' }));
            expect(reports.filter(phase => phase === 'rejected')).toHaveLength(retry ? 2 : 1);
            expect(gate.isBlocked()).toBe(false);
        } finally { gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore(); }
    });

    it.each(['execute', 'recover', 'applied-ack-loss', 'unknown-success'] as const)('keeps a reconstructed Hub reservation gated during committed %s consumption', async mode => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const hub = createRewindHubProcess(); const gate = new OpenCodeRuntimeGate();
        const marker = getProcessStartMarker(process.pid)!;
        const checkpoint = { sessionId: 'acp-session-1', messageIds: ['u1', 'a1', 'u2', 'a2'],
            userMessageIds: ['u1', 'u2'], localMessageIds: [] };
        const initial = await hub.call('init', { metadata: { path: '/tmp/hapi-opencode-test', host: 'fixture', flavor: 'opencode',
            opencodeSessionId: 'acp-session-1', opencodeWorkerId: gate.workerId,
            opencodeWorkerProcess: { workerId: gate.workerId, pid: process.pid, startMarker: marker },
            opencodeHistoryCheckpoint: checkpoint, conversationHistoryIndexes: { one: 0, two: 1 },
            capabilities: { conversationHistory: { rewindToMessage: true } } } });
        harness.clientMetadata = initial.session.metadata;
        let rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }, { id: 'a2', type: 'assistant', text: 'answer two' }];
        let staged: string | undefined; let stages = 0; let commits = 0; let loadCount = 0;
        let releaseConsumption!: () => void; let consumptionHeld = false; let consumptionReleased = false; let refreshAfterRelease = 0;
        const holding = new Promise<void>(resolve => { releaseConsumption = resolve; });
        harness.loadSessionImpl = async () => {
            loadCount++;
            if ((mode === 'recover' || mode === 'unknown-success') && loadCount === 2) throw new Error('synthetic first consumption failure');
            if ((mode === 'execute' && loadCount === 2) || (mode === 'recover' && loadCount === 3)) { consumptionHeld = true; await holding; }
            return 'acp-session-1';
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { stages++; staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { commits++; rows = rows.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let connected: (() => void) | undefined; let nextId = ''; let nextPending = false; let earlyRelease = false;
        let rejectionStarted = false; let rejectionCount = 0; let releaseRejection!: () => void;
        const rejectionHold = new Promise<void>(resolve => { releaseRejection = resolve; });
        const originalRelease = gate.release.bind(gate);
        vi.spyOn(gate, 'release').mockImplementation(id => { if (nextPending) earlyRelease = true; originalRelease(id); });
        Object.assign(session.client, { sessionId: initial.session.id, flushMetadata: async () => true, flush: async () => true,
            refreshMetadata: async () => { const value = await hub.call('snapshot'); harness.clientMetadata = value.session.metadata;
                if (consumptionReleased) refreshAfterRelease++; return true; },
            on: vi.fn((event: string, listener: () => void) => { if (event === 'connected') connected = listener; }), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                if (report.operation.operationId === nextId && report.phase === 'rejected') {
                    rejectionCount++; rejectionStarted = true; await rejectionHold;
                }
                const result = await hub.call('report', { report });
                harness.clientMetadata = result.session.metadata;
                if (mode === 'applied-ack-loss' && report.phase === 'applied') { consumptionHeld = true; await holding; throw new Error('synthetic applied ACK loss'); }
                if (mode === 'unknown-success' && report.phase === 'unknown') { consumptionHeld = true; await holding; }
                if (report.operation.operationId === nextId && result.operation.phase === 'rejected') nextPending = false;
                return result.operation;
            } });
        const launcher = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let firstExecution: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(rpcHandlers.get('rewind-conversation')).toBeTypeOf('function'));
            const first: OpenCodeRewindOperation = await hub.call('reserve', { localId: 'two' });
            firstExecution = Promise.resolve(rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: first }));
            if (mode === 'recover') {
                expect(await firstExecution).toMatchObject({ outcome: 'unknown' });
                await hub.call('answer', { operationId: first.operationId });
                expect(connected).toBeTypeOf('function'); connected!();
            }
            await vi.waitFor(() => expect(consumptionHeld).toBe(true));
            expect((await hub.call('snapshot')).session.metadata.opencodeRewind.phase).toBe('committed');
            expect(gate.isBlocked()).toBe(true);
            await hub.call('restart');
            const newer: OpenCodeRewindOperation = await hub.call('reserve', { localId: 'one' });
            nextId = newer.operationId; nextPending = true;
            await expect(Promise.resolve(rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'one', opencodeRewind: newer }))).rejects.toThrow('busy');
            await hub.call('answer', { operationId: newer.operationId });
            expect((await hub.call('snapshot')).session.metadata.opencodeRewind).toMatchObject({ operationId: nextId, phase: 'reserved' });
            consumptionReleased = true; releaseConsumption();
            if (mode !== 'recover') await firstExecution!.catch(() => {});
            if (mode === 'applied-ack-loss' || mode === 'unknown-success') {
                await vi.waitFor(() => expect(refreshAfterRelease).toBeGreaterThanOrEqual(3));
                expect(earlyRelease).toBe(false); expect(gate.isBlocked()).toBe(true);
                expect(() => gate.enterRuntime()).toThrow('pending reconciliation');
                expect(rejectionCount).toBe(0);
                const path = join(configuration.happyHomeDir, 'opencode-rewind',
                    (await import('@/utils/deterministicJson')).hashObject(initial.session.id), 'intent.json');
                expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ operation: { operationId: first.operationId },
                    phase: mode === 'unknown-success' ? 'unknown' : 'applied' });
                const final = await hub.call('snapshot');
                expect(final.session.metadata.opencodeRewind).toMatchObject({ operationId: nextId, phase: 'reserved' });
            } else {
                await vi.waitFor(() => { expect(earlyRelease).toBe(false); expect(rejectionStarted).toBe(true); });
                expect(gate.isBlocked()).toBe(true);
                expect(() => gate.enterRuntime()).toThrow('pending reconciliation');
                expect(rejectionCount).toBe(1);
                releaseRejection();
                await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
                const final = await hub.call('snapshot');
                expect(final.session.metadata.opencodeRewind).toMatchObject({ operationId: nextId, phase: 'rejected' });
                expect(final.rows.filter((row: { localId?: string }) => row.localId === 'one')).toHaveLength(1);
                expect(rejectionCount).toBe(1);
            }
            expect(stages).toBe(1); expect(commits).toBe(1);
        } finally {
            releaseConsumption(); releaseRejection(); await firstExecution?.catch(() => {});
            harness.loadSessionImpl = null; gate.release(); session.queue.close(); await launcher; fetchSpy.mockRestore();
            await hub.close();
        }
    });

    it.each([false, true])('automatically recovers a newer reservation after a stale queued rewind (retry=%s)', async retry => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined; let resumeFlush!: () => void;
        let holdFlush = true;
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id),
                userMessageIds: ['u1', 'u2'], localMessageIds: [] }, conversationHistoryIndexes: { one: 0, two: 1 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { rows = rows.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        });
        const gate = new OpenCodeRuntimeGate(); const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1'; const reports: Array<{ id: string; phase: string }> = [];
        let connected: (() => void) | undefined; let failOnce = retry;
        Object.assign(session.client, { sessionId: `superseded-rewind-${Date.now()}`, flushMetadata: async () => true,
            flush: async () => { if (holdFlush) { holdFlush = false; return await new Promise<boolean>(resolve => { resumeFlush = () => resolve(true); }); } return true; },
            refreshMetadata: async () => true, on: vi.fn((event: string, listener: () => void) => { if (event === 'connected') connected = listener; }), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                reports.push({ id: report.operation.operationId, phase: report.phase });
                if (report.operation.operationId === 'newer-two' && report.phase === 'rejected' && failOnce) { failOnce = false; throw new Error('synthetic rejection failure'); }
                const result = { ...report.operation, phase: report.phase === 'applied' ? 'committed' as const : report.phase };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: result,
                    ...(report.phase === 'applied' ? { opencodeHistoryCheckpoint: report.checkpoint, conversationHistoryIndexes: report.indexes } : {}) };
                return result;
            } });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            const proof = harness.clientMetadata!.opencodeWorkerProcess as { pid: number; startMarker: string } | undefined;
            const first: OpenCodeRewindOperation = { operationId: 'stale-one', nativeSessionId: 'acp-session-1', nativeMessageId: 'u2',
                workerId: gate.workerId, workerPid: proof?.pid ?? process.pid, workerStartMarker: proof?.startMarker ?? getProcessStartMarker(process.pid)!, requestedLocalId: 'two',
                cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 3, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = first;
            const old = rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: first }) as Promise<unknown>;
            await vi.waitFor(() => expect(resumeFlush).toBeTypeOf('function'));
            const newer = { ...first, operationId: 'newer-two', reservationVersion: 2 };
            harness.clientMetadata!.opencodeRewind = newer; resumeFlush();
            await expect(old).rejects.toThrow();
            if (retry) {
                await vi.waitFor(() => expect(reports.filter(item => item.id === 'newer-two' && item.phase === 'rejected')).toHaveLength(1));
                await new Promise<void>(resolve => setImmediate(resolve));
                expect(reports.filter(item => item.id === 'newer-two' && item.phase === 'rejected')).toHaveLength(1);
                expect(gate.isBlocked()).toBe(true); connected!();
            }
            await vi.waitFor(() => expect(harness.clientMetadata?.opencodeRewind).toMatchObject({ operationId: 'newer-two', phase: 'rejected' }));
            expect(reports.filter(item => item.id === 'stale-one')).toEqual([]);
            expect(reports.filter(item => item.id === 'newer-two' && item.phase === 'rejected')).toHaveLength(retry ? 2 : 1);
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            const next = { ...first, operationId: 'next-three', reservationVersion: 3 };
            harness.clientMetadata!.opencodeRewind = next;
            await vi.waitFor(async () => {
                expect(await rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: next })).toMatchObject({ success: true });
            });
            harness.promptImpl = async () => { rows.push({ id: 'u3', type: 'user', text: 'after' }); };
            session.queue.push('after rewind', createMode(), 'after');
            await vi.waitFor(() => expect(harness.promptCount).toBeGreaterThan(0));
        } finally { resumeFlush?.(); gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore(); }
    });

    it('consumes a newer prepared operation that commits before the automatic recovery refresh', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined; let stageCount = 0; let commitCount = 0; let loads = 0;
        let resumeOld!: () => void; let releasePrepared!: () => void; let sawPrepared!: () => void;
        let releaseDrain!: () => void; let drainStarted!: () => void;
        const prepared = new Promise<void>(resolve => { sawPrepared = resolve; });
        const holdPrepared = new Promise<void>(resolve => { releasePrepared = resolve; });
        const drainWaiting = new Promise<void>(resolve => { drainStarted = resolve; });
        const holdDrain = new Promise<void>(resolve => { releaseDrain = resolve; });
        let observedPrepared = false; let drainHeld = false;
        const gate = new OpenCodeRuntimeGate(); const sessionId = `superseded-committed-${Date.now()}`;
        const checkpoint = { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1', 'u2'], localMessageIds: [] };
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeHistoryCheckpoint: checkpoint,
            conversationHistoryIndexes: { one: 0, two: 1 } };
        harness.loadSessionImpl = async () => { loads++; return 'acp-session-1'; };
        const nativeRequest = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { stageCount++; staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { commitCount++; rows = rows.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(nativeRequest);
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        let holdFlush = true; const reports: string[] = [];
        const report = async (value: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
            reports.push(`${value.operation.operationId}:${value.phase}`);
            const result = { ...value.operation, phase: value.phase === 'applied' ? 'committed' as const : value.phase };
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: result,
                ...(value.phase === 'applied' ? { opencodeHistoryCheckpoint: value.checkpoint, conversationHistoryIndexes: value.indexes } : {}) };
            if (value.operation.operationId === 'newer-committed' && value.phase === 'prepared') { sawPrepared(); await holdPrepared; }
            return result;
        };
        Object.assign(session.client, { sessionId, flushMetadata: async () => true,
            flush: async () => { if (holdFlush) { holdFlush = false; return await new Promise<boolean>(resolve => { resumeOld = () => resolve(true); }); } return true; },
            refreshMetadata: async () => {
                const current = harness.clientMetadata?.opencodeRewind as OpenCodeRewindOperation | undefined;
                if (current?.operationId === 'newer-committed' && current.phase === 'prepared') {
                    if (!observedPrepared) observedPrepared = true;
                    else if (!drainHeld) { drainHeld = true; drainStarted(); await holdDrain; }
                }
                return true;
            }, on: vi.fn(), off: vi.fn(), reportOpenCodeRewind: report });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let newerExecution: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            const proof = harness.clientMetadata!.opencodeWorkerProcess as { pid: number; startMarker: string } | undefined;
            const old: OpenCodeRewindOperation = { operationId: 'stale-one', nativeSessionId: 'acp-session-1', nativeMessageId: 'u2',
                workerId: gate.workerId, workerPid: proof?.pid ?? process.pid, workerStartMarker: proof?.startMarker ?? getProcessStartMarker(process.pid)!,
                requestedLocalId: 'two', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 3, reservationVersion: 1,
                sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = old;
            const oldExecution = rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: old }) as Promise<unknown>;
            await vi.waitFor(() => expect(resumeOld).toBeTypeOf('function'));
            const newer = { ...old, operationId: 'newer-committed', workerId: 'other-worker', reservationVersion: 2 };
            harness.clientMetadata!.opencodeRewind = newer;
            const second = new OpenCodeRewind({ directory: join(configuration.happyHomeDir, 'opencode-rewind'), hapiSessionId: sessionId,
                workerId: 'other-worker', gate: new OpenCodeRuntimeGate(), baseUrl: 'http://synthetic-native', nativeSessionId: 'acp-session-1', headers: {},
                request: nativeRequest, report, getAuthoritativeOperation: async () => harness.clientMetadata?.opencodeRewind as OpenCodeRewindOperation,
                flush: async () => true, isIdle: () => true, sourceCheckpoint: () => checkpoint,
                sourceIndexes: () => ({ one: 0, two: 1 }), requestsFromPreviousWorkerCannotRun: () => false });
            newerExecution = second.execute(newer); await prepared;
            resumeOld(); await expect(oldExecution).rejects.toThrow();
            await vi.waitFor(() => expect(drainHeld).toBe(true)); await drainWaiting;
            releasePrepared(); expect(await newerExecution).toMatchObject({ success: true });
            const journal = second.readIntent()!;
            const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
            expect(exited.status).toBe(0);
            // Model a later recovery owner that has exited; the operation and
            // backup remain those of the real second controller above.
            const path = join(configuration.happyHomeDir, 'opencode-rewind',
                (await import('@/utils/deterministicJson')).hashObject(sessionId), 'intent.json');
            writeFileSync(path, JSON.stringify({ ...journal, ownerWorkerId: 'retired-recovery-worker',
                ownerProcess: { pid: exited.pid, startMarker: 'synthetic-retired-generation' } }));
            expect(stageCount).toBe(1); expect(commitCount).toBe(1);
            releaseDrain();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            // A finalized committed journal is terminal on recovery:
            // consumption is not re-run, so only the startup resume loads.
            expect(loads).toBe(1);
            expect(stageCount).toBe(1); expect(commitCount).toBe(1);
            expect(reports.filter(value => value === 'newer-committed:applied')).toHaveLength(1);
            expect(reports.some(value => value.startsWith('stale-one:'))).toBe(false);
        } finally {
            resumeOld?.(); releasePrepared?.(); releaseDrain?.(); await newerExecution;
            harness.loadSessionImpl = null; gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore();
        }
    });

    it('disables forks instead of failing consumption when a committed recovery reconciles diverged history', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined; let divergeNow = false;
        let resumeOld!: () => void; let releasePrepared!: () => void; let sawPrepared!: () => void;
        let releaseDrain!: () => void; let drainStarted!: () => void;
        const prepared = new Promise<void>(resolve => { sawPrepared = resolve; });
        const holdPrepared = new Promise<void>(resolve => { releasePrepared = resolve; });
        const drainWaiting = new Promise<void>(resolve => { drainStarted = resolve; });
        const holdDrain = new Promise<void>(resolve => { releaseDrain = resolve; });
        let observedPrepared = false; let drainHeld = false;
        const gate = new OpenCodeRuntimeGate(); const sessionId = `diverged-consumption-${Date.now()}`;
        const checkpoint = { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id), userMessageIds: ['u1', 'u2'], localMessageIds: [] };
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeHistoryCheckpoint: checkpoint,
            conversationHistoryIndexes: { one: 0, two: 1 } };
        harness.loadSessionImpl = async () => 'acp-session-1';
        const nativeRequest = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { rows = rows.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: divergeNow ? [{ id: 'msg_replacement', type: 'user' }] : rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(nativeRequest);
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        const reports: string[] = [];
        let holdFlush = true;
        const report = async (value: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
            reports.push(`${value.operation.operationId}:${value.phase}`);
            const result = { ...value.operation, phase: value.phase === 'applied' ? 'committed' as const : value.phase };
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: result,
                ...(value.phase === 'applied' ? { opencodeHistoryCheckpoint: value.checkpoint, conversationHistoryIndexes: value.indexes } : {}) };
            if (value.operation.operationId === 'newer-committed' && value.phase === 'prepared') { sawPrepared(); await holdPrepared; }
            return result;
        };
        Object.assign(session.client, { sessionId, flushMetadata: async () => true,
            flush: async () => { if (holdFlush) { holdFlush = false; return await new Promise<boolean>(resolve => { resumeOld = () => resolve(true); }); } return true; },
            refreshMetadata: async () => {
                const current = harness.clientMetadata?.opencodeRewind as OpenCodeRewindOperation | undefined;
                if (current?.operationId === 'newer-committed' && current.phase === 'prepared') {
                    if (!observedPrepared) observedPrepared = true;
                    else if (!drainHeld) { drainHeld = true; drainStarted(); await holdDrain; }
                }
                return true;
            }, on: vi.fn(), off: vi.fn(), reportOpenCodeRewind: report });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        let newerExecution: Promise<unknown> | undefined;
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            const proof = harness.clientMetadata!.opencodeWorkerProcess as { pid: number; startMarker: string } | undefined;
            const old: OpenCodeRewindOperation = { operationId: 'stale-one', nativeSessionId: 'acp-session-1', nativeMessageId: 'u2',
                workerId: gate.workerId, workerPid: proof?.pid ?? process.pid, workerStartMarker: proof?.startMarker ?? getProcessStartMarker(process.pid)!,
                requestedLocalId: 'two', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 3, reservationVersion: 1,
                sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = old;
            const oldExecution = rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: old }) as Promise<unknown>;
            await vi.waitFor(() => expect(resumeOld).toBeTypeOf('function'));
            const newer = { ...old, operationId: 'newer-committed', workerId: 'other-worker', reservationVersion: 2 };
            harness.clientMetadata!.opencodeRewind = newer;
            // The second controller dies between the applied report and its own
            // consumption: its consumeCommitted never resolves, so the journal
            // stays in the 'applied' phase for the launcher's recovery to finish.
            const second = new OpenCodeRewind({ directory: join(configuration.happyHomeDir, 'opencode-rewind'), hapiSessionId: sessionId,
                workerId: 'other-worker', gate: new OpenCodeRuntimeGate(), baseUrl: 'http://synthetic-native', nativeSessionId: 'acp-session-1', headers: {},
                request: nativeRequest, report, getAuthoritativeOperation: async () => harness.clientMetadata?.opencodeRewind as OpenCodeRewindOperation,
                flush: async () => true, isIdle: () => true, sourceCheckpoint: () => checkpoint,
                sourceIndexes: () => ({ one: 0, two: 1 }), requestsFromPreviousWorkerCannotRun: () => false,
                consumeCommitted: () => new Promise<void>(() => {}) });
            newerExecution = second.execute(newer); await prepared;
            resumeOld(); await expect(oldExecution).rejects.toThrow();
            await vi.waitFor(() => expect(drainHeld).toBe(true)); await drainWaiting;
            releasePrepared();
            await vi.waitFor(() => expect(second.readIntent()?.phase).toBe('applied'));
            const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
            expect(exited.status).toBe(0);
            const journalPath = join(configuration.happyHomeDir, 'opencode-rewind', hashObject(sessionId), 'intent.json');
            writeFileSync(journalPath, JSON.stringify({ ...second.readIntent()!, ownerWorkerId: 'retired-recovery-worker',
                ownerProcess: { pid: exited.pid, startMarker: 'synthetic-retired-generation' } }));
            // The recovering launcher must reconcile a native history that no
            // longer has the committed prefix: consumption catches the
            // divergence into disableFork instead of failing into 'unknown'.
            divergeNow = true;
            releaseDrain();
            await vi.waitFor(() => expect(gate.isBlocked()).toBe(false));
            expect(JSON.parse(readFileSync(journalPath, 'utf8')).phase).toBe('finalized');
            expect(harness.clientMetadata?.opencodeRewind).toMatchObject({ operationId: 'newer-committed', phase: 'committed' });
        } finally {
            resumeOld?.(); releasePrepared?.(); releaseDrain?.();
            harness.loadSessionImpl = null; gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore();
        }
    });

    it('finalizes a rejected ACK-loss journal on launcher restart before the next successful rewind', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let rows = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined;
        const gate = new OpenCodeRuntimeGate();
        const sessionId = `rejected-startup-${Date.now()}`;
        const first: OpenCodeRewindOperation = { operationId: 'old-rejected', nativeSessionId: 'acp-session-1',
            nativeMessageId: 'u2', workerId: gate.workerId, workerPid: process.pid,
            workerStartMarker: getProcessStartMarker(process.pid)!, requestedLocalId: 'two', cutoffSeq: 3,
            sourceEpoch: 0, sourceMaxSeq: 3, reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
        let authoritative: OpenCodeRewindOperation = first;
        let dropPreparation = true; let dropRejection = true;
        const checkpoint = { sessionId: 'acp-session-1', messageIds: rows.map(row => row.id),
            userMessageIds: ['u1', 'u2'], localMessageIds: [] };
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: checkpoint, conversationHistoryIndexes: { one: 0, two: 1 }, opencodeRewind: first };
        const nativeRequest = async (input: string | URL | Request) => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { rows = rows.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: rows, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        };
        const report = async (value: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
            if (value.phase === 'prepared' && dropPreparation) { dropPreparation = false; throw new Error('prepare ACK lost'); }
            if (value.phase === 'rejected' && dropRejection) {
                dropRejection = false; authoritative = { ...value.operation, phase: 'rejected' };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: authoritative };
                throw new Error('rejection ACK lost');
            }
            if (authoritative.phase !== 'rejected' || value.operation.operationId !== authoritative.operationId) {
                authoritative = { ...value.operation, phase: value.phase === 'applied' ? 'committed' : value.phase };
            }
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: authoritative,
                ...(value.phase === 'applied' ? { opencodeHistoryCheckpoint: value.checkpoint, conversationHistoryIndexes: value.indexes } : {}) };
            return authoritative;
        };
        const prior = new OpenCodeRewind({ directory: join(configuration.happyHomeDir, 'opencode-rewind'), hapiSessionId: sessionId,
            workerId: gate.workerId, gate, baseUrl: 'http://synthetic-native', nativeSessionId: 'acp-session-1', headers: {},
            request: nativeRequest, report, getAuthoritativeOperation: async () => authoritative,
            flush: async () => true, isIdle: () => true, sourceCheckpoint: () => checkpoint,
            sourceIndexes: () => ({ one: 0, two: 1 }), requestsFromPreviousWorkerCannotRun: () => false });
        expect(await prior.execute(first)).toMatchObject({ outcome: 'unknown' });
        expect(await prior.recover(authoritative)).toMatchObject({ outcome: 'unknown' });
        expect(authoritative.phase).toBe('rejected');
        const original = prior.readIntent()!; const backup = readFileSync(original.backupPath, 'utf8');
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(nativeRequest);
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true }); session.sessionId = 'acp-session-1';
        Object.assign(session.client, { sessionId, flushMetadata: async () => true, flush: async () => true,
            refreshMetadata: async () => true, on: vi.fn(), off: vi.fn(), reportOpenCodeRewind: report });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            expect(prior.readIntent()?.phase).toBe('finalized');
            expect(readFileSync(original.backupPath, 'utf8')).toBe(backup);
            const next = { ...first, operationId: 'next-after-rejection', reservationVersion: 2 };
            authoritative = next; harness.clientMetadata!.opencodeRewind = next;
            expect(await rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: next })).toMatchObject({ success: true });
            expect(rows.map(row => row.id)).toEqual(['u1', 'a1']);
        } finally { gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore(); }
    });

    it('consumes a successful rewind after same-wrapper remote/local/remote and drains a new input', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let current = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'answer' },
            { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined;
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: current.map(row => row.id),
                userMessageIds: ['u1', 'u2'], localMessageIds: [] }, conversationHistoryIndexes: { one: 0, two: 1 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { current = current.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: current, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        });
        const gate = new OpenCodeRuntimeGate();
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        const instance = { ...session, runtimeGate: gate };
        Object.assign(session.client, { sessionId: `same-wrapper-${Date.now()}`, flushMetadata: async () => true,
            flush: async () => true, refreshMetadata: async () => true, on: vi.fn(), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                const operation = { ...report.operation, phase: report.phase === 'applied' ? 'committed' as const : report.phase };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation,
                    ...(report.phase === 'applied' ? { opencodeHistoryCheckpoint: report.checkpoint, conversationHistoryIndexes: report.indexes } : {}) };
                return operation;
            } });
        let pending = opencodeRemoteLauncher(instance as never);
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.capabilities).toMatchObject({ conversationHistory: { rewindToMessage: true } }));
            const workerId = harness.clientMetadata!.opencodeWorkerId as string;
            const operation: OpenCodeRewindOperation = { operationId: 'same-wrapper-operation', nativeSessionId: 'acp-session-1',
                nativeMessageId: 'u2', workerId, workerPid: (harness.clientMetadata!.opencodeWorkerProcess as { pid: number } | undefined)?.pid ?? process.pid,
                workerStartMarker: (harness.clientMetadata!.opencodeWorkerProcess as { startMarker: string } | undefined)?.startMarker ?? getProcessStartMarker(process.pid)!, requestedLocalId: 'two', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 3,
                reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = operation;
            expect(await rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: operation })).toMatchObject({ success: true });
            await rpcHandlers.get('switch')!({ to: 'local' });
            expect(await pending).toBe('switch');
            expect(gate.isBlocked()).toBe(false);
            // A witnessed local turn is retained, rather than compared with
            // the obsolete prefix from before this committed operation.
            current.push({ id: 'local-turn', type: 'user', text: 'local input' });
            const checkpoint = harness.clientMetadata!.opencodeHistoryCheckpoint as { localMessageIds: string[] };
            checkpoint.localMessageIds.push('local-turn');
            harness.promptImpl = async () => { current.push({ id: 'new-remote-turn', type: 'user', text: 'new remote input' }); };
            session.queue.push('new remote input', createMode(), 'after');
            pending = opencodeRemoteLauncher(instance as never);
            await vi.waitFor(() => expect(harness.clientMetadata!.conversationHistoryIndexes).toMatchObject({ after: 2 }), { timeout: 1000 });
            expect(harness.promptCount).toBe(1);
            expect(gate.isBlocked()).toBe(false);
            expect(harness.clientMetadata!.opencodeWorkerId).toBe(workerId);
            expect(harness.clientMetadata!.opencodeHistoryCheckpoint).toMatchObject({ userMessageIds: ['u1', 'local-turn', 'new-remote-turn'] });
        } finally {
            gate.release(); session.queue.close(); await pending; fetchSpy.mockRestore();
        }
    });

    it.each(['during-load', 'after-load-response', 'queued-after-restore', 'load-failure', 'identity-mismatch'] as const)('suppresses real ACP history replay after a completed prompt and rewind (%s)', async (timing) => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const statics = AcpSdkBackend as unknown as Record<string, number>;
        const retryOptions = (AcpSdkBackend as unknown as { INIT_RETRY_OPTIONS: { maxAttempts: number } }).INIT_RETRY_OPTIONS;
        const originalMaxAttempts = retryOptions.maxAttempts;
        if (timing === 'load-failure') retryOptions.maxAttempts = 1;
        const originalTimings = Object.fromEntries([
            'UPDATE_QUIET_PERIOD_MS', 'UPDATE_DRAIN_TIMEOUT_MS', 'PRE_PROMPT_UPDATE_QUIET_PERIOD_MS',
            'PRE_PROMPT_UPDATE_DRAIN_TIMEOUT_MS', 'LATE_FLUSH_INTERVAL_MS',
            'LATE_FLUSH_QUIET_PERIOD_MS', 'LATE_FLUSH_WINDOW_MS'
        ].map(key => [key, statics[key]]));
        Object.assign(statics, { UPDATE_QUIET_PERIOD_MS: 5, UPDATE_DRAIN_TIMEOUT_MS: 100,
            PRE_PROMPT_UPDATE_QUIET_PERIOD_MS: 30, PRE_PROMPT_UPDATE_DRAIN_TIMEOUT_MS: 300,
            LATE_FLUSH_INTERVAL_MS: 5, LATE_FLUSH_QUIET_PERIOD_MS: 5, LATE_FLUSH_WINDOW_MS: 30 });
        const backend = new AcpSdkBackend({ command: 'opencode', flavor: 'opencode', textChunkMode: 'delta' });
        harness.backendOverride = backend;
        vi.spyOn(backend, 'initialize').mockResolvedValue();
        const internal = backend as unknown as {
            transport: unknown;
            handleNotification(method: string, params: unknown): void;
            sessionUpdateQueue: Promise<void>;
            messageHandler: unknown;
        };
        let current = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'a1', type: 'assistant', text: 'retained answer' }];
        let staged: string | undefined;
        let loadCount = 0;
        let promptCount = 0;
        let resolveReplay!: () => void;
        const replayDelivered = new Promise<void>(resolve => { resolveReplay = resolve; });
        let replayTimer: ReturnType<typeof setTimeout> | undefined;
        let releaseNotificationQueue: (() => void) | undefined;
        const replaySuppressed: boolean[] = [];
        const emit = (update: unknown) => internal.handleNotification('session/update', { sessionId: 'acp-session-1', update });
        const emitText = (text: string) => emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
        const replay = () => {
            replaySuppressed.push(internal.messageHandler === null);
            emitText('replayed retained answer');
            emit({ sessionUpdate: 'tool_call', toolCallId: 'replayed-tool', title: 'replayed retained tool',
                kind: 'read', status: 'completed', rawInput: { path: 'replayed-file' } });
            emitText('replayed buffered tail');
            resolveReplay();
        };
        internal.transport = {
            getProcessPid: () => process.pid,
            close: async () => {},
            sendNotification: () => {},
            sendRequest: async (method: string) => {
                if (method === 'session/load') {
                    if (++loadCount > 1) {
                        if (timing === 'queued-after-restore') {
                            const blocked = new Promise<void>(resolve => { releaseNotificationQueue = resolve; });
                            internal.sessionUpdateQueue = internal.sessionUpdateQueue.then(() => blocked);
                        }
                        if (timing === 'during-load') replay();
                        else if (timing === 'after-load-response') replayTimer = setTimeout(replay, 15);
                        else replay();
                        if (timing === 'load-failure') throw new Error('fixture reload failure');
                        if (timing === 'identity-mismatch') return { sessionId: 'unexpected-native-session' };
                    }
                    return { sessionId: 'acp-session-1' };
                }
                if (method === 'session/list') return { sessions: [] };
                if (method === 'session/prompt') {
                    const first = ++promptCount === 1;
                    current.push({ id: first ? 'u2' : 'u3', type: 'user', text: first ? 'two' : 'after rewind' });
                    current.push({ id: first ? 'a2' : 'a3', type: 'assistant', text: first ? 'completed-before-rewind' : 'fresh-after-rewind' });
                    emitText(first ? 'completed-before-rewind' : 'fresh-after-rewind');
                    return { stopReason: 'end_turn' };
                }
                throw new Error(`Unexpected ACP request: ${method}`);
            }
        };
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['u1', 'a1'],
                userMessageIds: ['u1'], localMessageIds: [] }, conversationHistoryIndexes: { one: 0 } };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { current = current.slice(0, 2); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.includes('/message?')) return Response.json({ data: current, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        });
        const gate = new OpenCodeRuntimeGate();
        const { session, rpcHandlers, agentMessages } = createSessionStub([{ message: 'two', mode: createMode(), localId: 'two' }], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        Object.assign(session.client, { sessionId: `reload-replay-${timing}-${Date.now()}`, flushMetadata: async () => true,
            flush: async () => true, refreshMetadata: async () => true, on: vi.fn(), off: vi.fn(),
            reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                const previous = harness.clientMetadata?.opencodeRewind as OpenCodeRewindOperation | undefined;
                const operation = previous?.phase === 'committed' ? previous
                    : { ...report.operation, phase: report.phase === 'applied' ? 'committed' as const : report.phase };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation,
                    ...(report.phase === 'applied' ? { opencodeHistoryCheckpoint: report.checkpoint, conversationHistoryIndexes: report.indexes } : {}) };
                // The Hub already committed deletion before runtime consumption reloads ACP.
                if (report.phase === 'applied') agentMessages.length = 0;
                return operation;
            } });
        const pending = opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        try {
            await vi.waitFor(() => {
                expect(harness.clientMetadata?.conversationHistoryIndexes).toMatchObject({ two: 1 });
                expect(session.thinking).toBe(false);
            });
            expect(JSON.stringify(agentMessages)).toContain('completed-before-rewind');
            expect(internal.messageHandler).not.toBeNull();
            const previousHandler = internal.messageHandler;
            expect(backend.isPromptRequestInFlight()).toBe(false);
            const operation: OpenCodeRewindOperation = { operationId: `reload-replay-${timing}`,
                nativeSessionId: 'acp-session-1', nativeMessageId: 'u2', workerId: harness.clientMetadata!.opencodeWorkerId as string,
                workerPid: (harness.clientMetadata!.opencodeWorkerProcess as { pid: number } | undefined)?.pid ?? process.pid,
                workerStartMarker: (harness.clientMetadata!.opencodeWorkerProcess as { startMarker: string } | undefined)?.startMarker ?? getProcessStartMarker(process.pid)!, requestedLocalId: 'two', cutoffSeq: 3, sourceEpoch: 0, sourceMaxSeq: 4,
                reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = operation;
            const result = await rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'two', opencodeRewind: operation });
            await replayDelivered;
            if (releaseNotificationQueue) {
                expect(internal.messageHandler).toBe(previousHandler);
                releaseNotificationQueue();
            }
            await internal.sessionUpdateQueue;
            const afterReload = JSON.stringify(agentMessages);
            if (timing === 'load-failure' || timing === 'identity-mismatch') {
                expect(result).toMatchObject({ success: false, outcome: 'unknown',
                    error: timing === 'load-failure' ? 'fixture reload failure' : 'Rewind native reload changed identity' });
                expect(gate.isBlocked()).toBe(true);
                expect(internal.messageHandler).toBe(previousHandler);
                expect(promptCount).toBe(1);
                expect(loadCount).toBe(2);
                expect(harness.clientMetadata?.opencodeRewind).toMatchObject({ phase: 'committed' });
                expect(harness.clientMetadata?.opencodeHistoryCheckpoint).toMatchObject({ messageIds: ['u1', 'a1'] });
                expect(afterReload).not.toContain('replayed');
                return;
            }
            expect(result).toMatchObject({ success: true });
            session.queue.push('after rewind', createMode(), 'after');
            await vi.waitFor(() => {
                expect(harness.clientMetadata?.conversationHistoryIndexes).toMatchObject({ after: 1 });
                expect(session.thinking).toBe(false);
            });
            expect(promptCount).toBe(2);
            expect(loadCount).toBe(2);
            expect.soft(afterReload).not.toContain('replayed');
            expect.soft(JSON.stringify(agentMessages)).not.toContain('replayed');
            expect(JSON.stringify(agentMessages)).toContain('fresh-after-rewind');
            expect(replaySuppressed).toEqual([true]);
            expect(gate.isBlocked()).toBe(false);
        } finally {
            if (replayTimer) clearTimeout(replayTimer);
            releaseNotificationQueue?.();
            session.queue.close();
            gate.release();
            try { await pending; } finally {
                fetchSpy.mockRestore();
                Object.assign(statics, originalTimings);
                retryOptions.maxAttempts = originalMaxAttempts;
            }
        }
    });

    it.each([false, true])('persists divergence after local undo (local-only turn=%s)', async (localOnly) => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        harness.clientMetadata = {
            path: '/tmp/hapi-opencode-test', host: 'fixture',
            conversationHistoryPoints: { 'local-original': true },
            conversationHistoryIndexes: { 'local-original': 0 },
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['msg_original'], userMessageIds: ['msg_original'],
                localMessageIds: localOnly ? ['msg_local_a', 'msg_local_b'] : [] }
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => new Response(JSON.stringify(
            init?.method === 'POST' ? { data: { id: 'ses_wrong_child' } }
                : String(input).includes('/message?') ? { data: localOnly
                    ? [{ id: 'msg_original', type: 'user' }, { id: 'msg_local_b', type: 'user' }]
                    : [{ id: 'msg_replacement', type: 'user' }], cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }
        )));
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        const pending = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            await expect(rpcHandlers.get('fork-conversation')!(localOnly ? {} : { messageLocalId: 'local-original' }))
                .rejects.toThrow(/diverg|not supported/i);
            expect(harness.clientMetadata?.conversationHistoryDiverged).toBe(true);
            expect(harness.clientMetadata?.conversationHistoryIndexes).toBeUndefined();
            expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
        } finally {
            session.queue.close();
            await pending;
            fetchSpy.mockRestore();
        }
    });

    it.each(['history-get', 'v2-discovery', 'metadata-flush', 'existing-fork-child'])('keeps ordinary ACP resume usable when optional verification fails (%s)', async (failure) => {
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['msg_original'], userMessageIds: ['msg_original'], localMessageIds: [] } };
        if (failure === 'existing-fork-child') harness.clientMetadata.forkedFrom = 'parent-hapi-session';
        if (failure === 'v2-discovery') {
            harness.detectedVersion = 'v2';
            harness.discoveredPort = null;
            harness.discoveredPassword = null;
        }
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('unavailable', { status: 503 }));
        try {
            const { session, agentMessages } = createSessionStub([{ message: 'keep chatting', mode: createMode() }]);
            session.sessionId = 'acp-session-1';
            if (failure === 'metadata-flush') Object.assign(session.client, { flushMetadata: vi.fn(async () => false) });
            await opencodeRemoteLauncher(session as never);
            expect(harness.promptCount).toBe(1);
            expect(agentMessages).not.toEqual(expect.arrayContaining([expect.objectContaining({ type: 'error' })]));
            expect(harness.clientMetadata?.capabilities).not.toHaveProperty('conversationHistory');
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it.each(['history-get', 'v2-discovery'])('retains strict validation for new fork children (%s)', async (failure) => {
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', forkedFrom: 'parent-hapi-session', opencodeForkPending: true,
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['msg_original'], userMessageIds: ['msg_original'], localMessageIds: [] } };
        if (failure === 'v2-discovery') harness.detectedVersion = 'v2';
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('unavailable', { status: 503 }));
        try {
            const { session } = createSessionStub([{ message: 'must not start', mode: createMode() }]);
            session.sessionId = 'acp-session-1';
            const ready = vi.fn();
            Object.assign(session.client, { emitSessionReady: ready });
            await expect(opencodeRemoteLauncher(session as never)).rejects.toThrow();
            expect(harness.promptCount).toBe(0);
            expect(ready).not.toHaveBeenCalled();
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('refuses strict fork-child entry until previous checkpoint writes are durable', async () => {
        harness.clientMetadata = { forkedFrom: 'parent-hapi-session', opencodeForkPending: true };
        const { session, rpcHandlers } = createSessionStub([]);
        session.sessionId = 'acp-session-1';
        Object.assign(session.client, { flushMetadata: vi.fn(async () => false) });
        await expect(opencodeRemoteLauncher(session as never)).rejects.toThrow('durable before remote entry');
        const fork = rpcHandlers.get('fork-conversation');
        if (fork) await expect((fork as (p: unknown) => Promise<unknown>)({})).rejects.toThrow();
        expect(harness.promptCount).toBe(0);
    });

    it('keeps a post-compaction identity baseline across local undo and remote current fork', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let ids = ['msg_user'];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ids.slice(), userMessageIds: ['msg_user'], localMessageIds: [] } };
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        compactHarness.triggerV2Impl = async () => {
            ids = ['msg_user', 'msg_compaction_summary'];
            return { kind: 'admitted' as const, compactionId: 'msg_compaction_summary' };
        };
        compactHarness.pollImpl = async () => ({ status: 'success', text: 'compaction summary' });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => new Response(JSON.stringify(
            init?.method === 'POST' ? { data: { id: 'ses_wrong_child' } }
                : String(input).includes('/message?') ? { data: ids.map((id, i) => ({ id, type: i === 0 ? 'user' : 'assistant' })), cursor: {} }
                    : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }
        )));
        try {
            const first = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);
            first.session.sessionId = 'acp-session-1';
            await opencodeRemoteLauncher(first.session as never);
            expect(harness.clientMetadata?.opencodeHistoryCheckpoint).toMatchObject({ messageIds: ['msg_user', 'msg_compaction_summary'] });
            ids = ['msg_user', 'msg_replacement_summary'];
            const second = createSessionStub([], { keepOpen: true });
            second.session.sessionId = 'acp-session-1';
            const pending = opencodeRemoteLauncher(second.session as never);
            try {
                await vi.waitFor(() => expect(second.rpcHandlers.has('fork-conversation')).toBe(true));
                await expect(second.rpcHandlers.get('fork-conversation')!({})).rejects.toThrow(/diverg|not supported/i);
                expect(harness.clientMetadata?.conversationHistoryDiverged).toBe(true);
                expect(fetchSpy.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
            } finally {
                second.session.queue.close();
                await pending;
            }
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('waits for checkpoint persistence before completing a prompt batch', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let persist!: () => void;
        const persistence = new Promise<void>((resolve) => { persist = resolve; });
        const { session } = createSessionStub([{ message: 'hello', localId: 'local-hello', mode: createMode() }]);
        let waitingForPersistence = false;
        Object.assign(session.client, { flushMetadata: vi.fn(async () => {
            if (harness.clientMetadata?.opencodeHistoryCheckpoint && harness.promptCount > 0) {
                waitingForPersistence = true;
                await persistence;
            }
            return true;
        }) });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => new Response(JSON.stringify(
            String(input).includes('/message?')
                ? { data: harness.promptCount ? [{ id: 'msg_hello', type: 'user' }] : [], cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }
        )));
        let finished = false;
        const pending = opencodeRemoteLauncher(session as never).then(() => { finished = true; });
        try {
            await vi.waitFor(() => expect(waitingForPersistence).toBe(true));
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(finished).toBe(false);
        } finally {
            persist();
            await pending;
            fetchSpy.mockRestore();
        }
    });

    it('forks the actual next prompt after automatic compaction adds internal user messages', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const messages: Array<{ id: string; type: string; text?: string }> = [];
        let forkBody: unknown;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            if (init?.method === 'POST') {
                forkBody = JSON.parse(init.body as string);
                return new Response(JSON.stringify({ data: { id: 'ses_compacted_fork' } }));
            }
            if (url.includes('/ses_compacted_fork/message')) {
                return new Response(JSON.stringify({ data: messages.filter((entry) => entry.type === 'user').slice(0, 3)
                    .map((entry) => ({ ...entry, id: 'forked_' + entry.id })), cursor: {} }));
            }
            return new Response(JSON.stringify(url.includes('/message?')
                ? { data: messages, cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }));
        });
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) {
                messages.push(
                    { id: 'msg_first', type: 'user' },
                    { id: 'msg_reply', type: 'assistant' },
                    { id: 'msg_compaction', type: 'user', text: 'Continue if you have next steps' },
                    { id: 'msg_summary', type: 'assistant' },
                    { id: 'msg_continue', type: 'user', text: 'Continue if you have next steps' }
                );
            } else {
                messages.push({ id: 'msg_second', type: 'user', text: 'second' });
            }
        };
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', localId: 'local-first', mode: createMode() },
            { message: 'second', localId: 'local-second', mode: createMode() }
        ], { keepOpen: true });
        const launcherPromise = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(harness.clientMetadata?.conversationHistoryPoints).toMatchObject({ 'local-second': true }));
            await new Promise<void>((resolve) => setImmediate(resolve));
            await expect(rpcHandlers.get('fork-conversation')!({ messageLocalId: 'local-second' }))
                .resolves.toEqual({ nativeSessionId: 'ses_compacted_fork', opencodeHistoryCheckpoint: {
                    sessionId: 'ses_compacted_fork', messageIds: ['forked_msg_first', 'forked_msg_compaction', 'forked_msg_continue'],
                    userMessageIds: ['forked_msg_first', 'forked_msg_compaction', 'forked_msg_continue'], localMessageIds: []
                } });
            expect(forkBody).toEqual({ before: 'msg_second' });
            expect(harness.clientMetadata?.conversationHistoryIndexes).toMatchObject({ 'local-first': 0, 'local-second': 3 });
        } finally {
            session.queue.close();
            await launcherPromise;
            fetchSpy.mockRestore();
        }
    });

    it('records no fork point when native history is unavailable', async () => {
        const { OpencodeConversationHistory } = await import('./conversationHistory');
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockResolvedValue(null);
        const rememberSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'rememberPromptIndex');
        const { session } = createSessionStub([
            { message: 'hello', mode: createMode() }
        ]);

        try {
            await opencodeRemoteLauncher(session as never);
            expect(countSpy).toHaveBeenCalled();
            expect(rememberSpy).not.toHaveBeenCalled();
        } finally {
            countSpy.mockRestore();
            rememberSpy.mockRestore();
        }
    });

    it('retries the native count for the next batch instead of reusing an unavailable position', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        const { OpencodeConversationHistory } = await import('./conversationHistory');
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockResolvedValueOnce(null).mockResolvedValueOnce(3);
        const rememberSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'rememberPromptIndex');
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => new Response(JSON.stringify(
            String(input).includes('/message?')
                ? { data: Array.from({ length: harness.promptCount === 0 ? 0 : harness.promptCount === 1 ? 1 : 4 }, (_, i) => ({ id: `msg_${i}`, type: 'user' })), cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }
        )));
        try {
            const { session } = createSessionStub([
                { message: 'unavailable', localId: 'local-unavailable', mode: createMode() },
                { message: 'recovered', localId: 'local-recovered', mode: createMode() }
            ]);
            await opencodeRemoteLauncher(session as never);
            expect(countSpy).toHaveBeenCalledTimes(2);
            expect(rememberSpy).toHaveBeenCalledExactlyOnceWith('local-recovered', 3);
        } finally {
            countSpy.mockRestore();
            rememberSpy.mockRestore();
            fetchSpy.mockRestore();
        }
    });

    it('reaches /clear only after the earlier prompt settles, without starting another OpenCode turn', async () => {
        let resolvePrompt: (() => void) | null = null;
        harness.promptImpl = () => new Promise<void>((resolve) => {
            resolvePrompt = resolve;
        });
        const onClearRequested = vi.fn();
        const onClearCleanupComplete = vi.fn(async () => {});
        const { session } = createSessionStub([
            { message: 'before-clear', mode: createMode() },
            { message: '', mode: createClearMode() }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, { onClearRequested, onClearCleanupComplete });
        while (!harness.events.includes('prompt:start')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(onClearRequested).not.toHaveBeenCalled();

        resolvePrompt!();
        await launcherPromise;

        expect(harness.events).toEqual(['prompt:start', 'prompt:end']);
        expect(harness.promptCount).toBe(1);
        expect(onClearRequested).toHaveBeenCalledTimes(1);
        expect(onClearCleanupComplete).toHaveBeenCalledTimes(1);
        // The sibling compact test below intentionally inspects its first
        // factory result; do not leave this test's backend instance behind.
        const backendModule = await import('./utils/opencodeBackend');
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it('reserves before native cleanup but does not complete the transition when cleanup fails', async () => {
        harness.disconnectImpl = async () => {
            throw new Error('disconnect failed');
        };
        const onClearRequested = vi.fn();
        const onClearCleanupComplete = vi.fn(async () => {});
        const onClearCleanupFailed = vi.fn(async () => {});
        const { session } = createSessionStub([
            { message: '', mode: createClearMode() }
        ]);

        await expect(opencodeRemoteLauncher(session as never, { onClearRequested, onClearCleanupComplete, onClearCleanupFailed })).rejects.toThrow('disconnect failed');
        expect(onClearRequested).toHaveBeenCalledTimes(1);
        expect(onClearCleanupComplete).not.toHaveBeenCalled();
        expect(onClearCleanupFailed).toHaveBeenCalledTimes(1);
        const backendModule = await import('./utils/opencodeBackend');
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it('never starts a blank native session when a fork child fails to load its native session', async () => {
        harness.clientMetadata = { forkedFrom: 'parent-session' };
        harness.loadSessionImpl = async () => {
            throw new Error('load failed');
        };
        const { session } = createSessionStub([
            { message: 'hello', mode: createMode(), localId: 'local-1' }
        ]);
        (session as { sessionId: string | null }).sessionId = 'ses_child';

        await expect(opencodeRemoteLauncher(session as never)).rejects.toThrow('load failed');
        const backendModule = await import('./utils/opencodeBackend');
        const backend = (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
        expect(backend.newSession).not.toHaveBeenCalled();
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it('falls back to a new native session when a plain resume fails', async () => {
        harness.loadSessionImpl = async () => {
            throw new Error('load failed');
        };
        const { session } = createSessionStub([
            { message: 'hello', mode: createMode() }
        ]);
        (session as { sessionId: string | null }).sessionId = 'ses_plain';

        const result = await opencodeRemoteLauncher(session as never);
        expect(result).toBe('exit');
        const backendModule = await import('./utils/opencodeBackend');
        const backend = (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
        expect(backend.newSession).toHaveBeenCalled();
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it('marks history diverged and drops stale locators after a resume falls back to a fresh native session', async () => {
        harness.clientMetadata = {
            capabilities: { conversationHistory: { forkCurrent: true, forkAtMessage: true } },
            conversationHistoryPoints: { local1: true },
            conversationHistoryIndexes: { local1: 0 }
        };
        harness.loadSessionImpl = async () => {
            throw new Error('load failed');
        };
        const { session } = createSessionStub([
            { message: 'hello', mode: createMode() }
        ]);
        (session as { sessionId: string | null }).sessionId = 'ses_plain';

        await opencodeRemoteLauncher(session as never);

        const divergedUpdate = harness.metadataUpdates.find((update) => update.conversationHistoryDiverged === true);
        expect(divergedUpdate).toBeDefined();
        expect(divergedUpdate!.conversationHistoryPoints).toBeUndefined();
        expect(divergedUpdate!.conversationHistoryIndexes).toBeUndefined();
        expect((divergedUpdate!.capabilities as Record<string, unknown>).conversationHistory).toBeUndefined();
    });

    it('keeps history disabled on a later launch when divergence was persisted', async () => {
        harness.clientMetadata = { conversationHistoryDiverged: true };
        const probeSpy = vi.spyOn(
            (await import('./conversationHistory')).OpencodeConversationHistory.prototype,
            'probeCapabilities'
        );
        const { session } = createSessionStub([
            { message: 'hello', mode: createMode() }
        ]);
        (session as { sessionId: string | null }).sessionId = 'ses_diverged';

        try {
            await opencodeRemoteLauncher(session as never);
            expect(probeSpy).not.toHaveBeenCalled();
        } finally {
            probeSpy.mockRestore();
        }
    });

    it.each(['permission', 'server'] as const)('aborts clear when %s cleanup fails', async (stage) => {
        if (stage === 'permission') harness.permissionCancelError = new Error('permission cleanup failed');
        else harness.serverStopError = new Error('server cleanup failed');
        const onClearRequested = vi.fn(async () => {});
        const onClearCleanupComplete = vi.fn(async () => {});
        const onClearCleanupFailed = vi.fn(async () => {});
        const { session } = createSessionStub([{ message: '', mode: createClearMode() }]);
        await expect(opencodeRemoteLauncher(session as never, {
            onClearRequested, onClearCleanupComplete, onClearCleanupFailed
        })).rejects.toThrow('cleanup failed');
        expect(onClearCleanupFailed).toHaveBeenCalledTimes(1);
        expect(onClearCleanupComplete).not.toHaveBeenCalled();
        expect(harness.cleanupEvents).toEqual(expect.arrayContaining([
            'cleanup:permission', 'cleanup:disconnect', 'cleanup:server-stop'
        ]));
    });

    it('reaches /clear only after an in-flight /compact has completed', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let resolveCompact: (() => void) | null = null;
        compactHarness.triggerImpl = () => new Promise((resolve) => {
            resolveCompact = () => resolve({ ok: true });
        });
        const onClearRequested = vi.fn();
        const { session } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') },
            { message: '', mode: createClearMode() }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {},
            onClearRequested
        });
        while (compactHarness.calls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(onClearRequested).not.toHaveBeenCalled();

        resolveCompact!();
        await launcherPromise;

        expect(compactHarness.calls).toHaveLength(1);
        expect(onClearRequested).toHaveBeenCalledTimes(1);
        const backendModule = await import('./utils/opencodeBackend');
        (backendModule.createOpencodeBackend as unknown as ReturnType<typeof vi.fn>).mockClear();
    });

    it('processes a queued /compact operation only after an earlier queued prompt has finished', async () => {
        let resolvePrompt: (() => void) | null = null;
        harness.promptImpl = () => new Promise<void>((resolve) => {
            resolvePrompt = resolve;
        });
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };

        // The compact item is queued right behind the prompt from the start
        // (both pre-populated via createSessionStub) — this is the exact
        // "message A generating, message B (compact) already queued" race a
        // prior design got wrong by running /compact through an
        // externally-invoked trigger instead of this same queue.
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/x') },
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Deterministically wait until the prompt is confirmed in-flight
        // (it will not resolve until we call resolvePrompt below).
        while (!harness.events.includes('prompt:start')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        // Give the loop several ticks to (incorrectly) run the already-queued
        // compact item ahead of the still-running prompt, if the fix weren't
        // in place.
        for (let i = 0; i < 5; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(compactHarness.calls).toEqual([]);
        expect(harness.events).toEqual(['prompt:start']);

        resolvePrompt!();
        await launcherPromise;

        expect(harness.events).toEqual(['prompt:start', 'prompt:end']);
        expect(compactHarness.calls.length).toBe(1);
    });

    it('processes a queued prompt only after an earlier queued /compact operation has finished', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };

        const { triggerOpencodeCompact } = await import('./utils/opencodeCompactBridge');
        const triggerMock = triggerOpencodeCompact as unknown as ReturnType<typeof vi.fn>;
        let resolveCompact: (() => void) | null = null;
        triggerMock.mockImplementationOnce((opts: { baseUrl: string; sessionId: string; providerId: string; modelId: string }) => {
            compactHarness.calls.push(opts);
            return new Promise((resolve) => {
                resolveCompact = () => resolve({ ok: true });
            });
        });

        // Compact is queued first this time, with a prompt right behind it.
        const { session } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') },
            { message: 'second', mode: createMode('ollama/x') }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Give the main loop plenty of ticks to (incorrectly) start the
        // queued prompt while compact is still in flight.
        for (let i = 0; i < 10; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(compactHarness.calls.length).toBe(1);
        expect(harness.promptCount).toBe(0);

        resolveCompact!();
        await launcherPromise;

        expect(harness.promptCount).toBe(1);
        expect(harness.events).toEqual(['prompt:start', 'prompt:end']);
    });

    it('runs the exact 3-stage scenario reported by HAPI Bot: prompt A generating, prompt B already queued, /compact arrives after — final order is A, B, compact', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const resolvers: Array<() => void> = [];
        harness.promptImpl = () => new Promise<void>((resolve) => {
            resolvers.push(resolve);
        });

        // Prompt A and prompt B are both already queued up front. Keep the
        // queue open so /compact can be pushed onto it mid-run, exactly like
        // runOpencode.ts's messageQueue.pushIsolated(...) call would while A
        // is still generating.
        const { session } = createSessionStub([
            { message: 'A', mode: createMode('ollama/x') },
            { message: 'B', mode: createMode('ollama/x') }
        ], { keepOpen: true });

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Wait until prompt A is confirmed in-flight.
        while (!harness.events.includes('prompt:start')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(harness.promptContents).toEqual([[{ type: 'text', text: expect.stringContaining('A') }]]);

        // /compact arrives now — after B was already queued, while A is
        // still generating.
        session.queue.pushIsolated('', { ...createMode('ollama/x'), operation: 'compact' });
        session.queue.close();

        // Resolve A; B must run to completion before compact fires, even
        // though /compact arrived before B had a chance to be dequeued.
        resolvers[0]!();
        while (harness.promptCount < 2) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(compactHarness.calls).toEqual([]);

        resolvers[1]!();
        await launcherPromise;

        expect(harness.promptContents).toEqual([
            [{ type: 'text', text: expect.stringContaining('A') }],
            [{ type: 'text', text: expect.stringContaining('B') }]
        ]);
        expect(compactHarness.calls.length).toBe(1);
        expect(harness.events).toEqual(['prompt:start', 'prompt:end', 'prompt:start', 'prompt:end']);
    });

    it('cancelling a /compact operation while it is still queued behind a running prompt keeps the REST bridge from ever being called', async () => {
        // Reproduces the exact scenario a PR reviewer bot reported: prompt A
        // is already generating, /compact is queued behind it (not yet
        // dequeued), and the user cancels /compact before A finishes.
        //
        // Note on what this test does and doesn't prove: `queue.cancelByLocalId`
        // removing a still-queued item and the dequeue loop never reaching a
        // removed item both already worked at this (launcher + MessageQueue2)
        // level before the runOpencode.ts fix below — this test would pass
        // either way, since it drives session.queue directly and never goes
        // through runOpencode.ts's onUserMessage/onCancelQueuedMessage
        // handlers. What actually changed with the fix — runOpencode.ts no
        // longer calling session.emitMessagesConsumed([localId]) synchronously
        // the instant /compact is queued, a leftover from when /compact ran
        // via a trigger function outside the queue entirely — is that the hub
        // would otherwise mark the message "invoked" before it was ever
        // dequeued and never ask the CLI to cancel it at all, so the cancel
        // request this test simulates (queue.cancelByLocalId) would never
        // have been *made* in the first place. That RED/GREEN is covered in
        // runOpencode.test.ts ("queues a /compact request..." — asserts
        // emitMessagesConsumed is not called at queue time). This test locks
        // in the launcher-side half of the contract that fix depends on: once
        // a cancel *does* reach the CLI for a still-queued /compact behind a
        // running prompt, the bridge must never be called.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const resolvers: Array<() => void> = [];
        harness.promptImpl = () => new Promise<void>((resolve) => {
            resolvers.push(resolve);
        });

        const { session } = createSessionStub([
            { message: 'A', mode: createMode('ollama/x') }
        ], { keepOpen: true });

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Wait until prompt A is confirmed in-flight.
        while (!harness.events.includes('prompt:start')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        // /compact is queued behind A while A is still generating — mirrors
        // runOpencode.ts's messageQueue.pushIsolated(...) call for a
        // /compact slash command.
        session.queue.pushIsolated('', { ...createMode('ollama/x'), operation: 'compact' }, 'local-compact');

        // The user cancels /compact before A finishes. It's still sitting
        // in the queue (never dequeued), so this must remove it cleanly —
        // the same call runOpencode.ts's onCancelQueuedMessage makes for any
        // other still-queued item.
        expect(session.queue.cancelByLocalId('local-compact')).toBe(true);
        session.queue.close();

        resolvers[0]!();
        await launcherPromise;

        expect(compactHarness.calls).toEqual([]);
        expect(harness.events).toEqual(['prompt:start', 'prompt:end']);
    });

    it('runs the compact POST callback inside suppression before reporting a verified completion', async () => {
        const opencodeBackendModule = await import('./utils/opencodeBackend');
        const factory = (opencodeBackendModule as unknown as { createOpencodeBackend: ReturnType<typeof vi.fn> }).createOpencodeBackend;
        let inSuppressionCallback = false;
        compactHarness.triggerImpl = async () => {
            expect(inSuppressionCallback).toBe(true);
            return { ok: true };
        };
        factory.mockImplementationOnce(() => ({
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async () => 'acp-session-1'),
            loadSession: vi.fn(async () => 'acp-session-1'),
            setModel: vi.fn(async () => {}),
            prompt: vi.fn(async () => {}),
            cancelPrompt: vi.fn(async () => {}),
            respondToPermission: vi.fn(async () => {}),
            onStderrError: vi.fn(),
            setSessionInfoUpdateListener: vi.fn(),
            refreshSessionInfo: vi.fn(async () => {}),
            onPermissionRequest: vi.fn(),
            disconnect: vi.fn(async () => {
            if (harness.disconnectImpl) {
                await harness.disconnectImpl();
            }
        }),
            getSessionModelsMetadata: vi.fn(() => ({
                currentModelId: 'ollama/qwen3.6:35b-a3b-q8_0-mtp',
                availableModels: []
            })),
            suppressUpdatesDuring: vi.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
                inSuppressionCallback = true;
                try {
                    return await fn();
                } finally {
                    inSuppressionCallback = false;
                }
            })
        }));

        const { session, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(compactHarness.operationEvents).toEqual(['snapshot', 'trigger', 'result']);

        expect(compactHarness.calls).toEqual([
            {
                baseUrl: 'http://127.0.0.1:48273',
                sessionId: 'acp-session-1',
                providerId: 'ollama',
                modelId: 'qwen3.6:35b-a3b-q8_0-mtp',
                signal: expect.any(AbortSignal)
            }
        ]);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started']);

        // The REST bridge call must run inside suppressUpdatesDuring so any
        // session/update notifications OpenCode streams while it's in
        // flight don't leak into the previous turn's onUpdate and render as
        // a duplicate assistant message (see AcpSdkBackend.suppressUpdatesDuring).
        const backendInstance = factory.mock.results[0]?.value as { suppressUpdatesDuring: ReturnType<typeof vi.fn> };
        expect(backendInstance.suppressUpdatesDuring).toHaveBeenCalledTimes(1);
    });

    it('switch-to-local (which reuses handleAbort()) interrupts an in-flight /compact REST call instead of blocking on it until it settles on its own', async () => {
        // Reproduces the exact bug a PR reviewer bot reported: triggerOpencodeCompact
        // is awaited with no way to interrupt it, so Stop/switch-to-local had
        // to wait out the REST call (which is deliberately unbounded — see
        // its doc comment) before the launcher could do anything else. Here
        // the mock REST call only ever settles if its AbortSignal fires,
        // exactly like a real fetch() under AbortSignal — so if handleAbort()
        // (invoked here via the 'switch' RPC, which routes through it before
        // exiting remote mode) doesn't actually abort it, this test times out.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let capturedSignal: AbortSignal | undefined;
        // Mirrors the real triggerOpencodeCompact's contract (never rejects
        // — an aborted fetch() is caught internally and turned into a
        // structured `{ ok: false }`), just driven by a signal instead of a
        // real network call.
        compactHarness.triggerImpl = (opts) => new Promise((resolve) => {
            capturedSignal = opts.signal;
            opts.signal?.addEventListener('abort', () => {
                resolve({ ok: false, error: 'The operation was aborted.' });
            });
        });

        const { session, sessionEvents, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Wait until the compact REST call is actually in flight.
        while (compactHarness.calls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(capturedSignal?.aborted).toBe(false);

        const switchHandler = rpcHandlers.get('switch') as (() => Promise<void>) | undefined;
        expect(switchHandler).toBeDefined();

        // Racing against a short timeout is the actual assertion: without
        // the fix, this promise (and therefore the whole launcher) never
        // settles, since the mock REST call above only resolves on abort.
        await Promise.race([
            switchHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('switch handler (handleAbort) did not return in time')), 2000))
        ]);
        expect(capturedSignal?.aborted).toBe(true);

        // The interrupted operation must not surface a stale result.
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started']);

        // The launcher must actually be able to leave remote mode — 'switch'
        // sets shouldExit before calling handleAbort(), so once that
        // interruption unblocks runCompactOperation(), the main loop should
        // exit on its own without any further input.
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit remote mode in time')), 2000))
        ]);
    });

    it('a plain Stop aborts the pre-POST marker snapshot GET and skips summarize because no server-side compaction has started', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let capturedSignal: AbortSignal | undefined;
        compactHarness.snapshotImpl = (opts) => new Promise((resolve) => {
            capturedSignal = opts.signal;
            opts.signal?.addEventListener('abort', () => resolve(null));
        });

        const { session, sessionEvents, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);
        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        while (compactHarness.markerSnapshotCalls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(capturedSignal?.aborted).toBe(false);

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await Promise.race([
            abortHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('plain Stop did not settle during snapshot GET')), 2000))
        ]);

        expect(capturedSignal?.aborted).toBe(true);
        expect(compactHarness.calls).toEqual([]);
        expect(session.thinking).toBe(false);
        expect(sessionEvents.filter((event) => event.type === 'message').map((event) => event.message))
            .toEqual(['📦 Compaction started']);
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not finish after snapshot GET abort')), 2000))
        ]);
    });

    it('a plain Stop aborts the post-POST semantic-result GET because summarize has already completed', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let capturedSignal: AbortSignal | undefined;
        compactHarness.resultImpl = (opts) => new Promise((resolve) => {
            capturedSignal = opts.signal;
            opts.signal?.addEventListener('abort', () => {
                resolve({ status: 'unverified', reason: 'Compaction result could not be verified.' });
            });
        });

        const { session, sessionEvents, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);
        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        while (compactHarness.resultCalls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(capturedSignal?.aborted).toBe(false);
        expect(compactHarness.calls).toHaveLength(1);

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await Promise.race([
            abortHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('plain Stop did not settle during result GET')), 2000))
        ]);

        expect(capturedSignal?.aborted).toBe(true);
        expect(session.thinking).toBe(false);
        expect(sessionEvents.filter((event) => event.type === 'message').map((event) => event.message))
            .toEqual(['📦 Compaction started']);
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not finish after result GET abort')), 2000))
        ]);
    });

    it('switch-to-local also interrupts an in-flight semantic-result GET (not just the triggerOpencodeCompact POST)', async () => {
        // Reproduces a second PR-review round's finding: the fix above only
        // wired the abort signal through triggerOpencodeCompact (the POST).
        // The semantic-result GET runCompactOperation() calls right after a
        // successful POST still had no way to be interrupted, so
        // Stop/switch-to-local could still block for as long as *that* call
        // took even after the POST-side fix landed. Here the POST resolves
        // immediately (ok:true) and the GET is the one that only settles on
        // abort.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let capturedSignal: AbortSignal | undefined;
        compactHarness.resultImpl = (opts) => new Promise((resolve) => {
            capturedSignal = opts.signal;
            opts.signal?.addEventListener('abort', () => {
                resolve({ status: 'unverified', reason: 'Compaction result could not be verified.' });
            });
        });

        const { session, sessionEvents, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Wait until the summary GET is actually in flight (i.e. the POST
        // already resolved successfully).
        while (compactHarness.resultCalls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(capturedSignal?.aborted).toBe(false);

        const switchHandler = rpcHandlers.get('switch') as (() => Promise<void>) | undefined;
        expect(switchHandler).toBeDefined();

        await Promise.race([
            switchHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('switch handler (handleAbort) did not return in time')), 2000))
        ]);
        expect(capturedSignal?.aborted).toBe(true);

        // No stale "Compaction completed" for an interrupted GET.
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started']);

        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit remote mode in time')), 2000))
        ]);
    });

    it('flips /compact availability to false synchronously the instant switch-to-local begins, before handleAbort()\'s async teardown (e.g. cancelPrompt) finishes', async () => {
        // Reproduces a fourth PR-review round's finding: availability used
        // to only reset on the *next* local-mode entry (loop.ts's
        // `runLocal:` callback), leaving a window between "switch was
        // requested" and "local mode actually started running" where
        // availability was still stale-true. A /compact slash command
        // arriving in that window would still queue normally
        // (runOpencode.ts's `compactSupported` flag hadn't flipped yet) —
        // and since local mode immediately hands back to remote when it
        // finds a non-empty queue, that queued compact could end up running
        // anyway despite the user having already asked to leave remote mode.
        //
        // cancelPrompt() is held pending here specifically so the assertion
        // below happens *during* handleAbort()'s async teardown, not merely
        // by the time the whole thing eventually settles — proving
        // availability flips at the earliest possible synchronous point
        // (requestExit()'s onLeavingRemote() call), not somewhere later in
        // the same unwind.
        let resolveCancelPrompt: (() => void) | null = null;
        harness.cancelPromptImpl = () => new Promise<void>((resolve) => {
            resolveCancelPrompt = resolve;
        });

        const availabilityEvents: boolean[] = [];
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: (available) => availabilityEvents.push(available)
        });

        // Wait until remote signals /compact is available (backend ready,
        // dequeue loop now idle waiting on the empty queue).
        while (!availabilityEvents.includes(true)) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(availabilityEvents).toEqual([true]);

        const switchHandler = rpcHandlers.get('switch') as (() => Promise<void>) | undefined;
        expect(switchHandler).toBeDefined();

        const switchPromise = switchHandler!();

        // Let the synchronous prefix of the switch/requestExit/handleAbort
        // call chain run, then check availability *before* releasing the
        // held cancelPrompt() — i.e. before handleAbort() can possibly have
        // finished.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(resolveCancelPrompt).not.toBeNull();
        expect(availabilityEvents).toEqual([true, false]);

        resolveCancelPrompt!();
        session.queue.close();
        await Promise.race([
            switchPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('switch handler did not settle in time')), 2000))
        ]);
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit remote mode in time')), 2000))
        ]);
    });

    it('never emits a trailing /compact availability(true) if a terminal switch-to-local/exit already ran while session initialization (newSession) was still pending', async () => {
        // A 9th PR-review round found the mirror-image bug to the test
        // above: onCompactAvailabilityChange(true) (right after
        // newSession/loadSession resolves) fires unconditionally — with no
        // way to know a switch/exit already happened *during* that pending
        // ACP round trip. That race can only be reached via the terminal
        // UI's onExit/onSwitchToLocal callbacks (wired up by
        // setupTerminal() before runMainLoop() even starts) — the RPC
        // 'abort'/'switch' handlers below don't exist yet at this point in
        // the sequence (setupAbortHandlers() only runs after
        // newSession/loadSession resolve), so they can't be used to
        // reproduce this specific window.
        //
        // requestExit() sets `this.shouldExit = true` synchronously, before
        // awaiting its handler (see RemoteLauncherBase.requestExit) — so by
        // the time the pending newSession() resolves and this code reaches
        // `onCompactAvailabilityChange?.(true)`, `this.shouldExit` already
        // reflects the switch/exit that happened in between. The bug: that
        // line used to fire regardless, resurrecting availability (and
        // transitively runOpencode.ts's compactSupported) even though the
        // session is on its way out — see that gate's compactTeardownInProgress
        // comment for why compactSupported flipping true makes it get
        // ignored entirely.
        let resolveNewSession: ((id: string) => void) | null = null;
        harness.newSessionImpl = () => new Promise<string>((resolve) => {
            resolveNewSession = resolve;
        });

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        const setRawModeStub = vi.fn();
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: setRawModeStub });

        try {
            const availabilityEvents: boolean[] = [];
            const { session } = createSessionStub([], { keepOpen: true });

            const launcherPromise = opencodeRemoteLauncher(session as never, {
                onCompactAvailabilityChange: (available) => availabilityEvents.push(available)
            });

            await vi.waitFor(() => expect(resolveNewSession).toBeTypeOf('function'));
            expect(inkHarness.lastRenderProps?.onSwitchToLocal).toBeDefined();
            expect(availabilityEvents).toEqual([]);

            await inkHarness.lastRenderProps!.onSwitchToLocal!();
            // requestExit()'s onLeavingRemote() fires synchronously — but
            // availability was never true yet, so this is the only event
            // so far.
            expect(availabilityEvents).toEqual([false]);

            // Now let the previously-pending newSession() resolve.
            resolveNewSession!('acp-session-late');

            for (let i = 0; i < 10; i++) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }

            // The fix: no trailing `true` ever gets appended once the
            // previously-pending newSession() resolves.
            expect(availabilityEvents).not.toContain(true);

            session.queue.close();
            await Promise.race([
                launcherPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit remote mode in time')), 2000))
            ]);

            // Final check once the launcher has actually settled — still no
            // `true` anywhere, regardless of how many times the (idempotent,
            // by design — see onLeavingRemote's doc comment) backstop in
            // start()'s finally re-fired `false` along the way.
            expect(availabilityEvents).not.toContain(true);
            expect(availabilityEvents.length).toBeGreaterThan(0);
            expect(availabilityEvents.every((value) => value === false)).toBe(true);
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) {
                Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            } else {
                delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
            }
        }
    });

    it('sends the verified compaction summary as the common collapsed card', async () => {
        compactHarness.compactionResult = { status: 'success', text: '## Objective\n- Did the thing' };
        harness.sessionModelsMetadata = { currentModelId: 'ollama/qwen3.6:35b-a3b-q8_0-mtp', availableModels: [] };

        const { session, sentAgentMessages, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(compactHarness.resultCalls).toEqual([
            {
                baseUrl: 'http://127.0.0.1:48273',
                sessionId: 'acp-session-1',
                markerIdsBefore: ['before-this-request'],
                signal: expect.any(AbortSignal)
            }
        ]);
        expect(sentAgentMessages).toHaveLength(1);
        expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: '## Objective\n- Did the thing' });
    });

    it('fork child startup does not republish the inherited automatic compaction its copied transcript already carries', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        // Hub fork state: the child's transcript was hydrated from the parent
        // (its auto-compaction card is already stored there under the parent
        // session's localId) and the child resumed its own forked native
        // session. The baseline transcript refresh below replays that same
        // completed compaction; republishing it would mint a child-session
        // localId the hub cannot dedupe against the copied card, appending a
        // duplicate historical summary at the child's tail.
        harness.clientMetadata = {
            path: '/tmp/hapi-opencode-test', host: 'fixture',
            forkedFrom: 'parent-hapi-session',
            opencodeForkPending: true,
            conversationHistoryPoints: { 'local-first': true },
            conversationHistoryIndexes: { 'local-first': 0 },
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['msg_marker', 'msg_summary'], userMessageIds: ['msg_marker'], localMessageIds: [] }
        };
        harness.transcriptFetchImpl = async () => Response.json([
            { info: { id: 'msg_marker', sessionID: 'acp-session-1', role: 'user' },
                parts: [{ id: 'part_marker', messageID: 'msg_marker', sessionID: 'acp-session-1', type: 'compaction', auto: true }] },
            { info: { id: 'msg_summary', sessionID: 'acp-session-1', role: 'assistant', summary: true, parentID: 'msg_marker', finish: 'stop' },
                parts: [{ id: 'part_summary', messageID: 'msg_summary', sessionID: 'acp-session-1', type: 'text', text: 'inherited summary', time: { end: 1 } }] }
        ]);
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => new Response(JSON.stringify(
            String(input).includes('/message?')
                ? { data: [{ id: 'msg_marker', type: 'user' }, { id: 'msg_summary', type: 'assistant' }], cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }
        )));
        const { session, sentAgentMessages } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        const sentLocalIds: unknown[] = [];
        const clientSend = session.client.sendAgentMessage.bind(session.client);
        Object.assign(session.client, {
            sendAgentMessage: (message: unknown, localId?: string) => {
                sentLocalIds.push(localId);
                clientSend(message);
            }
        });

        const launcherPromise = opencodeRemoteLauncher(session as never);
        try {
            // The baseline read is awaited before the event stream subscribes,
            // so the inherited compaction's replay has already been decided.
            await vi.waitFor(() => expect(harness.eventStreamOptions.length).toBe(1));

            // A compaction completing in the child after startup is a genuine
            // new event and must still publish under the child's localId.
            const onEvent = harness.eventStreamOptions[0]!.onEvent!;
            onEvent('message.updated', { info: { id: 'msg_new', sessionID: 'acp-session-1', role: 'user' } });
            onEvent('message.part.updated', { part: { id: 'part_new_marker', messageID: 'msg_new', sessionID: 'acp-session-1', type: 'compaction', auto: true } });
            onEvent('message.updated', { info: { id: 'msg_new_summary', sessionID: 'acp-session-1', role: 'assistant', summary: true, parentID: 'msg_new' } });
            onEvent('message.part.updated', { part: { id: 'part_new_text', messageID: 'msg_new_summary', sessionID: 'acp-session-1', type: 'text', text: 'child summary', time: { end: 2 } } });
            onEvent('message.updated', { info: { id: 'msg_new_summary', sessionID: 'acp-session-1', role: 'assistant', summary: true, parentID: 'msg_new', finish: 'stop' } });
            await vi.waitFor(() => expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: 'child summary' }));

            // Exactly one compaction summary card ends up in the child: the
            // copied one. The inherited replay must not add a second.
            expect(sentAgentMessages.filter((m: unknown) => (m as { type?: string; summary?: string }).type === 'compact-summary'
                && (m as { summary?: string }).summary === 'inherited summary')).toHaveLength(0);
            expect(sentLocalIds).toContain('opencode:acp-session-1:compaction:msg_new');
            expect(sentLocalIds).not.toContain('opencode:acp-session-1:compaction:msg_marker');
        } finally {
            session.queue.close();
            await Promise.race([
                launcherPromise,
                new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit in time')), 5000))
            ]);
            fetchSpy.mockRestore();
        }
    });

    it('does not report completion when HTTP success resolves to the observed empty terminal summary failure', async () => {
        compactHarness.compactionResult = {
            status: 'failed',
            reason: 'OpenCode returned an empty compaction summary.'
        };
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };

        const { session, sessionEvents, sentAgentMessages } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        await opencodeRemoteLauncher(session as never);

        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([
            '📦 Compaction started',
            '📦 Compaction failed: OpenCode returned an empty compaction summary.'
        ]);
        expect(sentAgentMessages).toEqual([]);
    });

    it('reports an unverified result rather than optimistically completing when association is unavailable', async () => {
        compactHarness.compactionResult = {
            status: 'unverified',
            reason: 'Compaction result could not be verified.'
        };
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };

        const { session, sessionEvents, sentAgentMessages } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        await opencodeRemoteLauncher(session as never);

        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([
            '📦 Compaction started',
            '📦 Compaction result could not be verified.'
        ]);
        expect(sentAgentMessages).toEqual([]);
    });

    it('never starts the compact at all if isLocalIdCancelled already reports the item cancelled the moment it is dequeued', async () => {
        // isLocalIdCancelled's backing Set (runOpencode.ts's
        // cancelledBeforeEnqueue) can only ever be populated during the
        // brief network round trip between the CLI emitting a queued
        // /compact item's "invoked" ack and the hub recording it — never
        // while the compact REST call is actually running (see that file's
        // doc comment for the full mechanism). So by the time the dequeue
        // loop gets here, a true result unconditionally means this compact
        // was cancelled before its REST request was ever sent — an 8th
        // PR-review round found the pre-start check round 7 added for
        // compactResultSuppressed needed the same treatment here: skip
        // starting the operation entirely rather than sending "📦
        // Compaction started" for a request that's about to be thrown away.
        //
        // A 10th PR-review round found this skip path also never told the
        // hub the queued item was done — session.onThinkingChange(true) is
        // never called here (that's the whole point of skipping), so
        // without an explicit clearQueuedThinkingGrace ack + a final
        // thinking=false keepalive, the web UI spinner could sit stuck for
        // the hub's full 15s queued-thinking grace window.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const isLocalIdCancelled = vi.fn((id: string) => id === 'compact-1');

        const { session, sessionEvents, sentAgentMessages, emitMessagesConsumedCalls, thinkingChangeCalls } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x'), localId: 'compact-1' }
        ]);

        await opencodeRemoteLauncher(session as never, { isLocalIdCancelled });

        expect(isLocalIdCancelled).toHaveBeenCalledWith('compact-1');
        expect(compactHarness.calls).toEqual([]);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([]);
        expect(sentAgentMessages).toEqual([]);
        expect(emitMessagesConsumedCalls).toEqual([
            { localIds: ['compact-1'], options: { clearQueuedThinkingGrace: true } }
        ]);
        expect(thinkingChangeCalls).toEqual([false]);
    });

    it('never starts the compact (not even the REST bridge call itself) if isLocalIdCancelled already reports the item cancelled the moment it is dequeued, regardless of localId', async () => {
        // Sibling of the test above using an unconditional isLocalIdCancelled
        // (vs. one keyed to a specific id) — doesn't mock triggerOpencodeCompact
        // at all, since the whole point is that it must never be called; doing
        // so also avoids leaking a mockImplementationOnce() that would never
        // get consumed (skip means it's never invoked) into a later test.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const isLocalIdCancelled = vi.fn(() => true);

        const { session, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x'), localId: 'compact-2' }
        ]);

        await opencodeRemoteLauncher(session as never, { isLocalIdCancelled });

        expect(compactHarness.calls).toEqual([]);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([]);
    });

    it('does not suppress the result when isLocalIdCancelled reports false', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const isLocalIdCancelled = vi.fn(() => false);

        const { session, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x'), localId: 'compact-3' }
        ]);

        await opencodeRemoteLauncher(session as never, { isLocalIdCancelled });

        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started']);
    });

    it('a plain Stop during an in-flight compact does not unblock the dequeue loop until the operation actually settles server-side, and suppresses the eventual result', async () => {
        // Reproduces the exact scenario a 6th PR-review round reported (and
        // that an earlier round's fix — always aborting compactAbortController
        // on any abort — was rejected for): Stop only interrupts the
        // *client's* HTTP request. The OpenCode server can still be
        // compacting the same session well after that, since session/update
        // notifications are a separate channel from that HTTP request's
        // lifecycle (see AcpSdkBackend.suppressUpdatesDuring's doc comment).
        // If the dequeue loop moved on to the next queued prompt as soon as
        // the client gave up, that prompt could run concurrently with a
        // compaction still touching the same session — breaking the "compact
        // and prompt never touch the session at once" invariant this
        // feature's whole queue-based redesign depends on. This mock's
        // triggerImpl only ever settles when the test explicitly resolves
        // it (standing in for "the server is still working"), never when
        // the client-side signal aborts — so if the fix regressed back to
        // unconditionally aborting on plain Stop, this test would hang/time
        // out rather than merely assert wrong.
        // (handleAbort()'s existing session.queue.reset() call clears any
        // still-queued items regardless of leavingRemote, so this
        // deliberately doesn't rely on a prompt queued behind the compact
        // surviving Stop — that's an orthogonal, pre-existing behavior.
        // Instead it uses the dequeue loop's 'ready' session event — only
        // ever sent from the loop's own finally block, once
        // runCompactOperation() actually returns — as the direct signal that
        // the loop advanced past this operation.)
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let resolveServerSideCompaction: (() => void) | null = null;
        let capturedSignal: AbortSignal | undefined;
        compactHarness.triggerImpl = (opts) => {
            capturedSignal = opts.signal;
            return new Promise((resolve) => {
                resolveServerSideCompaction = () => resolve({ ok: true });
                // Mirrors real triggerOpencodeCompact/fetch() semantics: an
                // aborted signal settles the call too (as a failure) — this
                // is what makes the test meaningfully distinguish "plain
                // Stop leaves the signal alone" from "plain Stop aborts it",
                // rather than both cases merely hanging identically.
                opts.signal?.addEventListener('abort', () => resolve({ ok: false, error: 'aborted' }));
            });
        };

        const { session, sessionEvents, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        while (compactHarness.calls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await abortHandler!();

        // Plain Stop must NOT abort the client-side signal.
        expect(capturedSignal?.aborted).toBe(false);

        // Several ticks pass — the loop must still be blocked inside
        // runCompactOperation(): no 'ready' event yet, and `thinking` must
        // stay true — nothing has actually stopped yet from the user's
        // perspective, so flipping it false here (as handleAbort used to,
        // unconditionally) would misleadingly suggest otherwise while the
        // server keeps compacting for real.
        for (let i = 0; i < 10; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(sessionEvents.some((event) => event.type === 'ready')).toBe(false);
        expect(session.thinking).toBe(true);

        // The server genuinely finishes now.
        resolveServerSideCompaction!();

        while (!sessionEvents.some((event) => event.type === 'ready')) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        // The result must be suppressed — no stale "Compaction completed"
        // for an action the user already asked to abort.
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started']);

        session.queue.close();
        await launcherPromise;
    });

    it('does not look up a summary when the compact REST call itself failed', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { triggerOpencodeCompact } = await import('./utils/opencodeCompactBridge');
        (triggerOpencodeCompact as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => ({ ok: false, error: 'boom' }));

        const { session, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/x') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(compactHarness.resultCalls).toEqual([]);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual(['📦 Compaction started', '📦 Compaction failed: boom']);
    });

    it('reports a clear failure when the session has no model metadata', async () => {
        // Default harness mock's getSessionModelsMetadata returns undefined
        // (harness.sessionModelsMetadata stays undefined).
        const { session, sessionEvents } = createSessionStub([
            { message: '', mode: createCompactMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(compactHarness.calls).toEqual([]);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([
            '📦 Compaction started',
            '📦 Compaction failed: OpenCode model metadata is not available; cannot determine provider/model for compaction.'
        ]);
    });

    it('switches the model for a queued /compact operation before running it, same as a prompt turn', async () => {
        // Addresses the reviewer's secondary concern: model/effort switching
        // must apply to a compact batch too, in its actual queue position —
        // not be skipped or applied "outside" the ordering guarantee.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/launch-default', availableModels: [] };

        const { session } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/switched') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'ollama/switched', flavor: 'opencode' }
        ]);
        // The compact REST call must reflect the just-switched model, not the
        // launch-time default it replaced.
        expect(compactHarness.calls).toEqual([
            {
                baseUrl: 'http://127.0.0.1:48273',
                sessionId: 'acp-session-1',
                providerId: 'ollama',
                modelId: 'switched',
                signal: expect.any(AbortSignal)
            }
        ]);
    });

    it('a switch-to-local firing during the inline model switch prevents the later snapshot/POST from starting', async () => {
        // The controller is created before inline model switching so terminal
        // exit is remembered. The cancellation check before the marker GET
        // must then prevent any delayed compact HTTP work after the switch.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/launch-default', availableModels: [] };
        let resolveSetModel: (() => void) | null = null;
        harness.setModelImpl = () => new Promise<void>((resolve) => {
            resolveSetModel = resolve;
        });

        const { session, rpcHandlers } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/switched') }
        ]);
        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        while (harness.setModelArgs.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(compactHarness.markerSnapshotCalls).toEqual([]);
        expect(compactHarness.calls).toEqual([]);

        const switchHandler = rpcHandlers.get('switch') as (() => Promise<void>) | undefined;
        expect(switchHandler).toBeDefined();
        await switchHandler!();
        (resolveSetModel as (() => void) | null)?.();

        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit in time')), 2000))
        ]);
        expect(compactHarness.markerSnapshotCalls).toEqual([]);
        expect(compactHarness.calls).toEqual([]);
    });

    it('a plain Stop firing during the inline model switch that precedes a compact batch prevents that compact from ever starting once the switch finishes, instead of unconditionally launching it anyway', async () => {
        // Reproduces a 7th PR-review round finding: compactAbortController
        // is created before the model/effort switch specifically so a
        // Stop/switch/exit landing during that switch has something to act
        // on (see its field doc comment). But a plain Stop only sets
        // compactResultSuppressed — that flag suppresses the eventual
        // RESULT of a request that's already in flight (see
        // runCompactOperation()'s isCancelled()), it does not stop
        // runCompactOperation() itself from being called in the first
        // place. Once the switch resolved, the dequeue loop used to call
        // runCompactOperation() unconditionally regardless — so a compact
        // cancelled *before* its REST request was ever sent would still
        // start a brand new one the instant the switch finished, blocking
        // the dequeue loop for however long that takes despite the user
        // having already cancelled before anything went out. Round 6's
        // "wait for a request that's actually in flight to really finish"
        // invariant only makes sense once a request has actually been sent
        // — there's nothing server-side to wait for here.
        //
        // A 10th PR-review round found this skip path also never told the
        // hub the queued item was done — same fix, same assertions, as the
        // isLocalIdCancelled sibling test above.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/launch-default', availableModels: [] };
        let resolveSetModel: (() => void) | null = null;
        harness.setModelImpl = () => new Promise<void>((resolve) => {
            resolveSetModel = resolve;
        });

        const { session, rpcHandlers, sessionEvents, emitMessagesConsumedCalls, thinkingChangeCalls } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/switched'), localId: 'compact-switch-1' }
        ]);

        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: () => {}
        });

        // Wait until the model switch is actually in flight.
        while (harness.setModelArgs.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(compactHarness.calls).toEqual([]);

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await abortHandler!();

        // Release the switch — the loop now decides what to do with the
        // compact batch. (Cast re-widens the type: see the sibling test
        // above for why TS narrows this to `never` otherwise.)
        (resolveSetModel as (() => void) | null)?.();

        // Give the loop several ticks to (incorrectly) start the compact
        // anyway, if the fix weren't in place.
        for (let i = 0; i < 10; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(compactHarness.calls).toEqual([]);
        // No "Compaction started/completed/failed" at all — the operation
        // never actually began.
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([]);
        expect(emitMessagesConsumedCalls).toEqual([
            { localIds: ['compact-switch-1'], options: { clearQueuedThinkingGrace: true } }
        ]);
        expect(thinkingChangeCalls).toEqual([false]);

        // The loop went back to waiting on the (now-empty) queue after
        // skipping the cancelled compact — close it so the launcher can
        // exit, same as every other test in this file that reaches the
        // dequeue loop's steady state.
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not exit in time')), 2000))
        ]);
    });

    it('creates a fresh compactAbortController for each sequential compact operation — no leak or cross-clearing between them', async () => {
        // Backs up the "still same controller" guard in runCompactOperation()'s
        // finally block (which only clears this.compactAbortController if it's
        // still the instance this call created) with an executable check, not
        // just the code comment's claim that two runCompactOperation calls can
        // never overlap. Two isolated /compact items dequeued back-to-back
        // must each get their own independent controller.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const capturedSignals: AbortSignal[] = [];
        compactHarness.triggerImpl = (opts) => {
            capturedSignals.push(opts.signal!);
            return Promise.resolve({ ok: true });
        };

        const { session } = createSessionStub([], { keepOpen: true });
        session.queue.pushIsolated('', createCompactMode('ollama/x'), 'compact-1');
        session.queue.pushIsolated('', createCompactMode('ollama/x'), 'compact-2');
        session.queue.close();

        await opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });

        expect(capturedSignals.length).toBe(2);
        expect(capturedSignals[0]).not.toBe(capturedSignals[1]);
        // Neither should be left in an aborted state by the other's cleanup.
        expect(capturedSignals[0].aborted).toBe(false);
        expect(capturedSignals[1].aborted).toBe(false);
    });

    it('does not leak compactResultSuppressed into a later compact operation — a Stop-suppressed compact #1 does not silence a normally-completed compact #2', async () => {
        // Companion to the controller-freshness test above: compactAbortController
        // isn't the only piece of per-operation state runCompactOperation()
        // reads — compactResultSuppressed (set by a plain Stop, see
        // handleAbort()'s doc comment) must also be scoped to the operation
        // that was actually Stopped, not linger and silence an unrelated
        // later compact that completes normally.
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let resolveFirstCompaction: (() => void) | null = null;
        compactHarness.triggerImpl = (opts) => {
            const callIndex = compactHarness.calls.length;
            if (callIndex === 1) {
                // First call: hangs until the test explicitly resolves it,
                // standing in for "the server is still compacting" — same
                // pattern as the plain-Stop-blocking test above.
                return new Promise((resolve) => {
                    resolveFirstCompaction = () => resolve({ ok: true });
                });
            }
            return Promise.resolve({ ok: true });
        };

        // compact #2 is deliberately pushed *after* Stop below, not
        // upfront: handleAbort() unconditionally calls session.queue.reset(),
        // which would otherwise clear it before it's ever dequeued (an
        // orthogonal, pre-existing behavior — see the plain-Stop-blocking
        // test above's comment on the same point).
        const { session, sessionEvents, sentAgentMessages, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.queue.pushIsolated('', createCompactMode('ollama/x'), 'compact-1');

        const launcherPromise = opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });

        while (compactHarness.calls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await abortHandler!();

        session.queue.pushIsolated('', createCompactMode('ollama/x'), 'compact-2');
        harness.promptImpl = async () => {
            const event = harness.eventStreamOptions[0].onEvent!;
            for (const [id, auto] of [['canceled', false], ['automatic', true]] as const) {
                event('message.updated', { info: { id, sessionID: 'acp-session-1', role: 'user' } });
                event('message.part.updated', { part: { id: `${id}-marker`, messageID: id, sessionID: 'acp-session-1', type: 'compaction', auto } });
                event('message.updated', { info: { id: `${id}-summary`, sessionID: 'acp-session-1', role: 'assistant', summary: true, parentID: id } });
                event('message.part.updated', { part: { id: `${id}-text`, messageID: `${id}-summary`, sessionID: 'acp-session-1', type: 'text', text: `${id} summary`, time: { end: 1 } } });
                event('message.updated', { info: { id: `${id}-summary`, sessionID: 'acp-session-1', role: 'assistant', summary: true, parentID: id, finish: 'stop' } });
            }
        };
        session.queue.push('after', createMode());
        session.queue.close();

        // Compact #1 genuinely finishes now — its result must stay suppressed.
        resolveFirstCompaction!();

        // Wait for compact #2 to actually run and finish too.
        while (compactHarness.calls.length < 2) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await launcherPromise;

        expect(sentAgentMessages).not.toContainEqual({ type: 'compact-summary', summary: 'canceled summary' });
        expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: 'automatic summary' });
        expect(sentAgentMessages.filter((m: unknown) => (m as { type?: string }).type === 'compact-summary')).toHaveLength(2);
        const messages = sessionEvents.filter((event) => event.type === 'message').map((event) => event.message);
        expect(messages).toEqual([
            '📦 Compaction started', // compact #1
            '📦 Compaction started', // compact #2
            // compact #2's structured result is asserted below
        ]);
    });

    it('injects the skill lookup instruction only on the first prompt', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode() },
            { message: 'second', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(JSON.stringify(harness.promptContents[0])).toContain('$name');
        expect(JSON.stringify(harness.promptContents[0])).toContain('skill_lookup');
        expect(JSON.stringify(harness.promptContents[0])).toContain('hapi_change_title');
        expect(JSON.stringify(harness.promptContents[1])).not.toContain('skill_lookup');
    });

    it.each(['v1', 'v2'] as const)('leaves media delivery to tool discovery on opencode %s', async (version) => {
        harness.detectedVersion = version;
        const { session } = createSessionStub([
            { message: 'first', mode: createMode() },
            { message: 'second', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        for (const prompt of harness.promptContents) {
            expect(JSON.stringify(prompt)).not.toContain('display_image');
            expect(JSON.stringify(prompt)).not.toContain('display_video');
            expect(JSON.stringify(prompt)).not.toContain('display_media');
        }
        expect(JSON.stringify(harness.promptContents[0])).toContain('hapi_change_title');
    });

    it('spawns the ACP backend with an explicit --port/--hostname from allocateFreePort', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        const opencodeBackendModule = await import('./utils/opencodeBackend');
        const factory = (opencodeBackendModule as unknown as { createOpencodeBackend: ReturnType<typeof vi.fn> }).createOpencodeBackend;
        const lastCall = factory.mock.calls.at(-1)?.[0] as { cwd?: string; port?: number; hostname?: string };
        expect(lastCall.port).toBe(48273);
        expect(lastCall.hostname).toBe('127.0.0.1');
    });

    it('applies the requested startup model eagerly so thought_level is discoverable before the first turn', async () => {
        // The OpenCode CLI was launched with --model hy3-free, but the ACP
        // session's own default (mirrored into the metadata) is big-pickle.
        harness.sessionModelsMetadata = { currentModelId: 'opencode/big-pickle', availableModels: [] };
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
        };
        const { session } = createSessionStub([
            { message: 'first', mode: createModeWithEffort(undefined, 'high') }
        ]);
        session.model = 'opencode/hy3-free';

        await opencodeRemoteLauncher(session as never);

        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'opencode/hy3-free', flavor: 'opencode' }
        ]);
        // The effort lookup that seeds currentBackendEffort must run *after*
        // the eager setModel, so it observes the new model's thought_level.
        const eagerModelIndex = harness.events.indexOf('setModel:opencode/hy3-free');
        expect(eagerModelIndex).toBeGreaterThanOrEqual(0);
        const lookupAfterEager = harness.thoughtLevelLookups.find((at) => at > eagerModelIndex);
        expect(lookupAfterEager).toBeDefined();
        expect(lookupAfterEager!).toBeLessThan(harness.events.indexOf('prompt:start'));
    });

    it('holds synchronous admission across the eager native model request', async () => {
        const gate = new OpenCodeRuntimeGate();
        harness.sessionModelsMetadata = { currentModelId: 'default', availableModels: [] };
        const { session } = createSessionStub([]);
        session.model = 'requested';
        let rejected = false;
        harness.setModelImpl = async () => {
            try { gate.reserve(); } catch { rejected = true; }
            if (!rejected) gate.release();
        };
        await opencodeRemoteLauncher({ ...session, runtimeGate: gate } as never);
        expect(rejected).toBe(true);
    });

    it('ignores an eager startup model failure and lets the first batch retry inline', async () => {
        let eagerFailed = false;
        harness.setModelImpl = async () => {
            if (!eagerFailed) {
                eagerFailed = true;
                throw new Error('Transient backend failure');
            }
        };
        harness.sessionModelsMetadata = { currentModelId: 'opencode/big-pickle', availableModels: [] };
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }]
        };
        const { session, sessionEvents } = createSessionStub([
            { message: 'first', mode: createMode('opencode/hy3-free') }
        ]);
        session.model = 'opencode/hy3-free';

        await opencodeRemoteLauncher(session as never);

        // Eager attempt happened once and failed; the first batch then retried
        // via the existing inline switch path.
        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'opencode/hy3-free', flavor: 'opencode' },
            { sessionId: 'acp-session-1', modelId: 'opencode/hy3-free', flavor: 'opencode' }
        ]);
        // The inline switch must also refresh the cached effort from the fresh
        // thought_level options (set_config_option changes the backend's
        // effort currentValue).
        const inlineSwitchIndex = harness.events.lastIndexOf('setModel:opencode/hy3-free');
        const lookupAfterInline = harness.thoughtLevelLookups.find((at) => at > inlineSwitchIndex);
        expect(lookupAfterInline).toBeDefined();
        // The eager attempt failed, but the inline retry succeeded — so the
        // user never sees a "Failed to switch model" notice.
        const failureNotices = sessionEvents.filter(
            (event) => event.type === 'message' && typeof event.message === 'string' && event.message.includes('Failed to switch model')
        );
        expect(failureNotices.length).toBe(0);
        expect(harness.promptCount).toBe(1);
    });

    it('does not call setModel when the requested startup model matches the session default', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/x') }
        ]);
        session.model = 'ollama/x';

        await opencodeRemoteLauncher(session as never);

        expect(harness.setModelArgs).toEqual([]);
        expect(harness.promptCount).toBe(1);
    });

    it('calls setModel with opencode flavor between turns when the queued model differs', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/exaone:4.5-33b-q8') },
            { message: 'second', mode: createMode('mlx/qwen3:0.6b') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.bridgeOptions).toEqual({
            onChangeTitle: expect.any(Function),
            skillLookup: { workingDirectory: '/tmp/hapi-opencode-test', flavor: 'opencode' }
        });
        expect(harness.refreshSessionInfoCalls).toEqual([
            { sessionId: 'acp-session-1', cwd: '/tmp/hapi-opencode-test' },
            { sessionId: 'acp-session-1', cwd: '/tmp/hapi-opencode-test' }
        ]);

        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'mlx/qwen3:0.6b', flavor: 'opencode' }
        ]);
        expect(harness.promptCount).toBe(2);
    });

    it('does not call setModel when the model is unchanged across turns', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/exaone:4.5-33b-q8') },
            { message: 'second', mode: createMode('ollama/exaone:4.5-33b-q8') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.setModelArgs).toEqual([]);
        expect(harness.promptCount).toBe(2);
    });

    it('latches inline switching off after a method-not-found response and notifies the user once', async () => {
        harness.setModelImpl = async () => {
            throw new Error('Method not found: session/set_model');
        };
        const { session, sessionEvents } = createSessionStub([
            { message: 'first', mode: createMode('ollama/a') },
            { message: 'second', mode: createMode('ollama/b') },
            { message: 'third', mode: createMode('ollama/c') }
        ]);

        await opencodeRemoteLauncher(session as never);

        // Only one setModel attempt — latched off after the first method-not-found
        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'ollama/b', flavor: 'opencode' }
        ]);
        const unsupportedMessages = sessionEvents.filter(
            (event) =>
                event.type === 'message' &&
                typeof event.message === 'string' &&
                event.message.includes('does not support inline model switching')
        );
        expect(unsupportedMessages.length).toBe(1);
        expect(harness.promptCount).toBe(3);
    });

    it('reports a transient setModel error and continues with the previous model', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/a', availableModels: [] };
        let attempts = 0;
        harness.setModelImpl = async () => {
            attempts++;
            throw new Error('Transient backend failure');
        };
        const { session, sessionEvents, setModel, pushKeepAlive } = createSessionStub([
            { message: 'first', mode: createMode('ollama/a') },
            { message: 'second', mode: createMode('ollama/b') }
        ]);
        const rollbacks: Array<string | null> = [];

        await opencodeRemoteLauncher(session as never, {
            onModelRollback: (model) => rollbacks.push(model)
        });

        expect(attempts).toBe(1);
        const failureMessages = sessionEvents.filter(
            (event) =>
                event.type === 'message' &&
                typeof event.message === 'string' &&
                event.message.includes('Failed to switch model')
        );
        expect(failureMessages.length).toBe(1);
        expect(failureMessages[0]?.message).toContain('ollama/b');
        expect(setModel).toHaveBeenCalledWith('ollama/a');
        expect(session.model).toBe('ollama/a');
        expect(pushKeepAlive).toHaveBeenCalledTimes(1);
        expect(rollbacks).toEqual(['ollama/a']);
        expect(harness.promptCount).toBe(2);
    });

    it('rejects unsupported reasoning effort values before calling setConfigOption', async () => {
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ]
        };
        const { session, setModelReasoningEffort } = createSessionStub([
            { message: 'first', mode: createModeWithEffort(undefined, 'high') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.setConfigOptionArgs).toEqual([]);
        expect(setModelReasoningEffort).toHaveBeenCalledWith('low');
        expect(harness.promptCount).toBe(1);
    });

    it('syncs hub effort state after coercing an unsupported request to a different supported value', async () => {
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'high',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ]
        };
        const { session, setModelReasoningEffort, pushKeepAlive } = createSessionStub([
            { message: 'first', mode: createModeWithEffort(undefined, 'max') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.setConfigOptionArgs).toEqual([
            { sessionId: 'acp-session-1', configId: 'effort', value: 'low' }
        ]);
        expect(setModelReasoningEffort).toHaveBeenCalledWith('low');
        expect(pushKeepAlive).toHaveBeenCalledTimes(1);
        expect(harness.promptCount).toBe(1);
    });

    it('resets to the backend launch-time default model when the queued mode.model is null', async () => {
        // Seed the backend with a launch-time default model so the launcher
        // captures it as `defaultBackendModel`. Without that, `/model default`
        // resolves to null and the launcher has nothing to switch back to.
        const opencodeBackendModule = await import('./utils/opencodeBackend');
        const factory = (opencodeBackendModule as unknown as { createOpencodeBackend: ReturnType<typeof vi.fn> }).createOpencodeBackend;
        const originalImpl = factory.getMockImplementation();
        factory.mockImplementationOnce(() => {
            const backend = (originalImpl as () => Record<string, unknown>)();
            backend.getSessionModelsMetadata = vi.fn(() => ({
                currentModelId: 'ollama/launch-default',
                availableModels: []
            }));
            return backend;
        });

        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/custom') },
            { message: 'second', mode: createResetMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        // Switch to custom on turn 1, then back to the launch-time default on turn 2.
        expect(harness.setModelArgs).toEqual([
            { sessionId: 'acp-session-1', modelId: 'ollama/custom', flavor: 'opencode' },
            { sessionId: 'acp-session-1', modelId: 'ollama/launch-default', flavor: 'opencode' }
        ]);
        expect(harness.promptCount).toBe(2);
    });

    it('calls setConfigOption for OpenCode reasoning effort changes', async () => {
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
            ]
        };
        const { session } = createSessionStub([
            { message: 'first', mode: createModeWithEffort(undefined, 'high') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.setConfigOptionArgs).toEqual([
            { sessionId: 'acp-session-1', configId: 'effort', value: 'high' }
        ]);
        expect(harness.promptCount).toBe(1);
    });

    it('rolls back session reasoning effort when OpenCode rejects the switch', async () => {
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
            ]
        };
        harness.setConfigOptionImpl = async () => {
            throw new Error('Transient backend failure');
        };
        const { session, sessionEvents, setModelReasoningEffort, pushKeepAlive } = createSessionStub([
            { message: 'first', mode: createModeWithEffort(undefined, 'high') }
        ]);
        const rollbacks: Array<string | null> = [];

        await opencodeRemoteLauncher(session as never, {
            onReasoningEffortRollback: (effort) => rollbacks.push(effort)
        });

        expect(harness.setConfigOptionArgs).toEqual([
            { sessionId: 'acp-session-1', configId: 'effort', value: 'high' }
        ]);
        expect(setModelReasoningEffort).toHaveBeenCalledWith('low');
        expect(pushKeepAlive).toHaveBeenCalledTimes(1);
        expect(rollbacks).toEqual(['low']);
        expect(sessionEvents.some(
            (event) => event.type === 'message'
                && typeof event.message === 'string'
                && event.message.includes('Failed to switch reasoning effort')
        )).toBe(true);
        expect(harness.promptCount).toBe(1);
    });

    it('injects plan-mode instructions into plan turns', async () => {
        const { session } = createSessionStub([
            { message: 'design the fix', mode: createPlanMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        const content = harness.promptContents[0] as Array<{ type: string; text: string }>;
        expect(content[0]?.text).toContain('You are in plan mode');
        expect(content[0]?.text).toContain('Do not execute tools');
        expect(content[0]?.text).toContain('design the fix');
        expect(content[0]?.text).toContain('hapi_change_title');
    });

    it('registers a listOpencodeModels RPC handler that returns the backend cache', async () => {
        // Override getSessionModelsMetadata for this run only.
        const fixtureModels = [
            { modelId: 'ollama/exaone:4.5-33b-q8', name: 'Ollama EXAONE' },
            { modelId: 'mlx/qwen3:0.6b', name: 'MLX Qwen3' }
        ];
        const opencodeBackendModule = await import('./utils/opencodeBackend');
        const factory = (opencodeBackendModule as unknown as { createOpencodeBackend: ReturnType<typeof vi.fn> }).createOpencodeBackend;
        factory.mockImplementationOnce(() => ({
            initialize: vi.fn(async () => {}),
            newSession: vi.fn(async () => 'acp-session-1'),
            loadSession: vi.fn(async () => 'acp-session-1'),
            setModel: vi.fn(async () => {}),
            prompt: vi.fn(async () => {}),
            cancelPrompt: vi.fn(async () => {}),
            respondToPermission: vi.fn(async () => {}),
            onStderrError: vi.fn(),
            setSessionInfoUpdateListener: vi.fn(),
            refreshSessionInfo: vi.fn(async () => {}),
            onPermissionRequest: vi.fn(),
            disconnect: vi.fn(async () => {
            if (harness.disconnectImpl) {
                await harness.disconnectImpl();
            }
        }),
            getSessionModelsMetadata: vi.fn((sessionId: string) => {
                if (sessionId === 'acp-session-1') {
                    return { availableModels: fixtureModels, currentModelId: 'ollama/exaone:4.5-33b-q8' };
                }
                return undefined;
            })
        }));

        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', mode: createMode('ollama/exaone:4.5-33b-q8') }
        ]);
        await opencodeRemoteLauncher(session as never);

        const handler = rpcHandlers.get('listOpencodeModels');
        expect(handler).toBeDefined();
        const result = await handler!(undefined) as Record<string, unknown>;
        expect(result).toEqual({
            success: true,
            availableModels: fixtureModels,
            currentModelId: 'ollama/exaone:4.5-33b-q8'
        });
    });

    it('listOpencodeModels handler returns unavailable when backend has no metadata', async () => {
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);
        await opencodeRemoteLauncher(session as never);

        const handler = rpcHandlers.get('listOpencodeModels');
        expect(handler).toBeDefined();
        const result = await handler!(undefined) as Record<string, unknown>;
        expect(result).toEqual({
            success: false,
            error: 'OpenCode model metadata is not available'
        });
    });

    it('registers a listOpencodeReasoningEffortOptions RPC handler that returns ACP options', async () => {
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ]
        };
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);
        await opencodeRemoteLauncher(session as never);

        const handler = rpcHandlers.get('listOpencodeReasoningEffortOptions');
        expect(handler).toBeDefined();
        const result = await handler!(undefined) as Record<string, unknown>;
        expect(result).toEqual({
            success: true,
            options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' }
            ],
            currentValue: 'low',
            currentModelId: null,
            targetModelId: null
        });
    });

    it('listOpencodeReasoningEffortOptions handler returns unavailable when backend has no thought level option', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'opencode/big-pickle', availableModels: [] };
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);
        await opencodeRemoteLauncher(session as never);

        const handler = rpcHandlers.get('listOpencodeReasoningEffortOptions');
        expect(handler).toBeDefined();
        const result = await handler!(undefined) as Record<string, unknown>;
        expect(result).toEqual({
            success: false,
            error: 'OpenCode reasoning effort options are not available',
            currentModelId: 'opencode/big-pickle',
            targetModelId: 'opencode/big-pickle'
        });
    });

    it('reports the resolved default target while the backend still uses the previous model', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'opencode/default', availableModels: [] };
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);
        await opencodeRemoteLauncher(session as never);

        harness.sessionModelsMetadata = { currentModelId: 'opencode/previous', availableModels: [] };
        const result = await rpcHandlers.get('listOpencodeReasoningEffortOptions')!(undefined) as Record<string, unknown>;
        expect(result).toMatchObject({
            currentModelId: 'opencode/previous',
            targetModelId: 'opencode/default'
        });
    });

    it('reports a stall stderr error only once per prompt', async () => {
        harness.hangPrompt = true;
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        const launchPromise = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(harness.events).toContain('prompt:start'));
        expect(session.thinking).toBe(true);
        expect(harness.stderrHandler).toBeTypeOf('function');

        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'API quota exceeded. Please check your billing or wait for quota reset.',
            raw: 'quota exceeded for provider'
        });
        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'Retrying after quota error.',
            raw: 'retrying in 30 seconds'
        });

        expect(session.thinking).toBe(false);
        expect(harness.cancelPrompt).toHaveBeenCalledTimes(1);
        expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');
        expect(agentMessages).toEqual([{
            type: 'error',
            message: 'API quota exceeded. Please check your billing or wait for quota reset.'
        }]);

        harness.resolvePrompt!();
        await launchPromise;
    });

    it('routes HTTP/2 cancel stderr through the error agent message pipeline', async () => {
        harness.hangPrompt = true;
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        const launchPromise = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(harness.stderrHandler).toBeTypeOf('function'));

        const message = 'Error: T: [canceled] http/2 stream closed with error code CANCEL (0x8)';
        harness.stderrHandler!({
            type: 'unknown',
            message,
            raw: message
        });

        expect(session.thinking).toBe(false);
        expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');
        expect(agentMessages).toContainEqual({ type: 'error', message });

        harness.resolvePrompt!();
        await launchPromise;
    });

    it('surfaces non-stall stderr as error without clearing thinking or canceling prompt', async () => {
        harness.hangPrompt = true;
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        const launchPromise = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(harness.events).toContain('prompt:start'));
        expect(session.thinking).toBe(true);

        harness.stderrHandler!({
            type: 'authentication',
            message: 'Authentication failed. Please check your credentials.',
            raw: 'status 401 unauthenticated'
        });

        expect(session.thinking).toBe(true);
        expect(harness.cancelPrompt).not.toHaveBeenCalled();
        expect(agentMessages).toContainEqual({
            type: 'error',
            message: 'Authentication failed. Please check your credentials.'
        });

        harness.resolvePrompt!();
        await launchPromise;
    });

    it('subscribes to the agent event stream for this session and directory, and closes it on teardown', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.eventStreamOptions).toHaveLength(1);
        expect(harness.eventStreamOptions[0]).toMatchObject({
            baseUrl: 'http://127.0.0.1:48273',
            // Without the directory the endpoint reports nothing at all, and
            // says so with neither an error nor a 404.
            directory: '/tmp/hapi-opencode-test',
            sessionId: 'acp-session-1'
        });
        // A stream left open would keep reconnecting to a process that is gone.
        expect(harness.eventStreamCloseCount).toBe(1);
    });

    it('reports an upstream retry as progress carrying the provider text, not as a failure', async () => {
        harness.hangPrompt = true;
        const { session, agentMessages, claudeSessionMessages, thinkingChangeCalls } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        const launchPromise = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(harness.eventStreamOptions).toHaveLength(1));
        await vi.waitFor(() => expect(harness.events).toContain('prompt:start'));

        harness.eventStreamOptions[0].onRetry({
            attempt: 2,
            message: 'Rate limit exceeded: free-models-per-day.'
        });

        // Sent on the api_error channel the web timeline folds, not the error
        // channel — the agent is still working.
        expect(agentMessages).toEqual([]);
        expect(claudeSessionMessages).toHaveLength(1);
        expect(claudeSessionMessages[0]).toMatchObject({
            type: 'system',
            subtype: 'api_error',
            retryAttempt: 2,
            maxRetries: 0
        });
        // The provider's own words survive; without them the timeline says
        // only "Retrying...".
        const error = (claudeSessionMessages[0] as { error: { message: string } }).error;
        expect(error.message).toContain('Rate limit exceeded: free-models-per-day.');
        expect(error.message).toContain('attempt 2');
        // A retry is not a turn boundary: the session really is still busy,
        // and the hub owns how that composes with its queue grace.
        expect(session.thinking).toBe(true);
        expect(thinkingChangeCalls).toEqual([true]);

        harness.resolvePrompt!();
        await launchPromise;
    });

    it('tells the user why the prompt failed instead of pointing at logs they cannot read', async () => {
        // The agent's own explanation already reaches this process: the ACP
        // transport rejects `session/prompt` with the JSON-RPC error message
        // verbatim (AcpStdioTransport's response handler). Discarding it left
        // a remote user — the only user this launcher has — staring at a
        // session that stopped for no stated reason, with "check the logs"
        // pointing at a machine they are not sitting in front of.
        harness.promptImpl = async () => {
            throw new Error('Internal error: Rate limit exceeded: free-models-per-day. Add credits to unlock 1000 free models.');
        };
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(agentMessages).toEqual([{
            type: 'error',
            message: 'OpenCode prompt failed: Rate limit exceeded: free-models-per-day. Add credits to unlock 1000 free models.'
        }]);
    });

    it('settles a successful prompt after a rejected foreground prompt and inline model switch', async () => {
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) {
                throw Object.assign(new Error('Internal error: fixture model retired'), { code: -32603 });
            }
        };
        const { session, agentMessages } = createSessionStub([
            { message: 'try this', mode: createMode('ollama/a') },
            { message: 'try this', mode: createMode('ollama/b') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(harness.events.filter(event => event.startsWith('prompt:') || event.startsWith('setModel:'))).toEqual([
            'prompt:start', 'setModel:ollama/b', 'prompt:start', 'prompt:end'
        ]);
        const errors = agentMessages.filter(message =>
            typeof message === 'object' && message !== null && 'type' in message && message.type === 'error'
        );
        expect(errors).toEqual([
            { type: 'error', message: 'OpenCode prompt failed: fixture model retired' }
        ]);
    });

    it.each([
        ['a code-less error', new Error('No ACP response code')],
        ['an indeterminate transport error', Object.assign(indeterminateError('ACP prompt timed out'), { code: -32603 })]
    ])('keeps the foreground writer unresolved after %s', async (_label, error) => {
        const { logger } = await import('@/ui/logger');
        vi.mocked(logger.warn).mockClear();
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) throw error;
        };
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/a') },
            { message: 'second', mode: createMode('ollama/b') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(logger.warn).toHaveBeenCalledWith('[opencode-remote] prompt failed', expect.objectContaining({
            message: 'OpenCode input outcome is unresolved'
        }));
    });

    it('logs the prompt error name, message and code', async () => {
        const { logger } = await import('@/ui/logger');
        const prefix = 'Internal error: fixture model retired ';
        const longMessage = prefix + 'x'.repeat(OPENCODE_PROVIDER_TEXT_MAX_LENGTH);
        harness.promptImpl = async () => {
            throw Object.assign(new Error(longMessage), {
                code: -32603,
                data: { errorName: 'provider.invalid-request' }
            });
        };
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(logger.warn).toHaveBeenCalledWith('[opencode-remote] prompt failed', {
            errorName: 'provider.invalid-request',
            message: `${longMessage.slice(0, OPENCODE_PROVIDER_TEXT_MAX_LENGTH - 1)}…`,
            code: -32603
        });
    });

    it('delivers both the raw stderr dump and the readable sentence on a hard error', async () => {
        // Measured (isolated E2E, stub provider answering 400): OpenCode
        // dumps the JSON-RPC error onto stderr, the shared ACP reader splits
        // it line by line, and each line is reported — then the rejected
        // session/prompt reaches the catch. Both arrive, on purpose. The
        // fragments are upstream's existing behaviour and the sentence is
        // the only line of the set a person can read, so it follows them as
        // a summary rather than as a repeat. An earlier revision suppressed
        // it as a duplicate; see reportPromptFailure's doc comment for why
        // that is not coming back.
        harness.promptImpl = async () => {
            harness.stderrHandler!({
                type: 'unknown',
                message: 'Error handling request {',
                raw: 'Error handling request {'
            });
            harness.stderrHandler!({
                type: 'unknown',
                message: 'message: "Internal error: SENTINEL stub rejected the request",',
                raw: 'message: "Internal error: SENTINEL stub rejected the request",'
            });
            throw new Error('Internal error: SENTINEL stub rejected the request');
        };
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(agentMessages).toEqual([
            { type: 'error', message: 'Error handling request {' },
            { type: 'error', message: 'message: "Internal error: SENTINEL stub rejected the request",' },
            { type: 'error', message: 'OpenCode prompt failed: SENTINEL stub rejected the request' }
        ]);
    });

    it('falls back to the original wording when the failure carries no message at all', async () => {
        const { logger } = await import('@/ui/logger');
        harness.promptImpl = async () => {
            throw new TypeError('');
        };
        const { session, agentMessages } = createSessionStub([
            { message: 'first', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(logger.warn).toHaveBeenCalledWith('[opencode-remote] prompt failed', expect.objectContaining({ errorName: 'TypeError' }));
        expect(agentMessages).toEqual([{
            type: 'error',
            message: 'OpenCode prompt failed. Check logs for details.'
        }]);
    });

    it('serializes setModel after the previous prompt resolves', async () => {
        const { session } = createSessionStub([
            { message: 'first', mode: createMode('ollama/a') },
            { message: 'second', mode: createMode('ollama/b') }
        ]);

        await opencodeRemoteLauncher(session as never);

        // Order must be: prompt(1) start/end → setModel → prompt(2) start/end
        expect(harness.events).toEqual([
            'prompt:start',
            'prompt:end',
            'setModel:ollama/b',
            'prompt:start',
            'prompt:end'
        ]);
    });

    it('uses native IDs for text snapshots, preserves live forwarding, and does not forward unclassified v1 ACP text', async () => {
        const addMessage = vi.spyOn(MessageBuffer.prototype, 'addMessage');
        const { session, agentMessages } = createSessionStub([{ message: 'first', mode: createMode() }]);
        const launcherPromise = opencodeRemoteLauncher(session as never);
        while (!harness.events.includes('prompt:start')) await new Promise<void>(resolve => setImmediate(resolve));
        harness.promptOnMessage!({ type: 'text', text: 'unclassified ACP summary' });
        const event = harness.eventStreamOptions[0].onEvent!;
        event('message.updated', { info: { id: 'answer', role: 'assistant', sessionID: 'acp-session-1' } });
        event('message.part.updated', { part: { id: 'stream-1', messageID: 'answer', sessionID: 'acp-session-1', type: 'text', text: 'partial' } });
        event('message.part.updated', { part: { id: 'stream-1', messageID: 'answer', sessionID: 'acp-session-1', type: 'text', text: 'partial settled', time: { end: 1 } } });
        expect(agentMessages).toContainEqual({ type: 'message', message: 'partial', id: 'stream-1', streamSnapshot: true, live: true });
        expect(agentMessages).toContainEqual({ type: 'message', message: 'partial settled', id: 'stream-1', streamSnapshot: true });
        expect(agentMessages.some((message: unknown) => JSON.stringify(message).includes('unclassified ACP summary'))).toBe(false);
        expect(addMessage).not.toHaveBeenCalledWith('partial', 'assistant');
        expect(addMessage).toHaveBeenCalledWith('partial settled', 'assistant');
        await launcherPromise;
        addMessage.mockRestore();
    });

    it('forwards the native question tool as AskUserQuestion with the multiSelect flag the web reads', async () => {
        const { session, agentMessages } = createSessionStub([{ message: 'first', mode: createMode() }]);
        const launcherPromise = opencodeRemoteLauncher(session as never);
        while (!harness.events.includes('prompt:start')) await new Promise<void>(resolve => setImmediate(resolve));

        harness.promptOnMessage!({
            type: 'tool_call',
            id: 'call-question',
            name: 'question',
            status: 'in_progress',
            input: { questions: [{ header: '승인', question: '진행할까요?', options: [{ label: '승인', description: 'ok' }], multiple: true }] }
        });
        harness.promptOnMessage!({
            type: 'tool_call',
            id: 'call-other',
            name: 'bash',
            status: 'in_progress',
            input: { command: 'ls' }
        });

        expect(agentMessages).toContainEqual(expect.objectContaining({
            type: 'tool-call',
            callId: 'call-question',
            name: 'AskUserQuestion',
            input: { questions: [{ header: '승인', question: '진행할까요?', options: [{ label: '승인', description: 'ok' }], multiSelect: true }] }
        }));
        expect(agentMessages).toContainEqual(expect.objectContaining({ type: 'tool-call', callId: 'call-other', name: 'bash' }));
        await launcherPromise;
    });

    it('surfaces a question OpenCode could not show as a failed tool result with its message', async () => {
        const { session, agentMessages } = createSessionStub([{ message: 'first', mode: createMode() }]);
        const launcherPromise = opencodeRemoteLauncher(session as never);
        while (!harness.events.includes('prompt:start')) await new Promise<void>(resolve => setImmediate(resolve));
        const unshown = "The question couldn't be shown to the user in this client. Continue without an answer.";

        harness.promptOnMessage!({ type: 'tool_call', id: 'call-question', name: 'question', status: 'failed', input: { questions: [] } });
        harness.promptOnMessage!({ type: 'tool_result', id: 'call-question', status: 'failed', output: { error: unshown } });

        expect(agentMessages).toContainEqual(expect.objectContaining({
            type: 'tool-call', callId: 'call-question', name: 'AskUserQuestion', status: 'failed'
        }));
        expect(agentMessages).toContainEqual({
            type: 'tool-call-result', callId: 'call-question', output: { error: unshown }, is_error: true
        });
        await launcherPromise;
    });

    describe('pending question forms are cancelled', () => {
        it('when the turn ends', async () => {
            const { session } = createSessionStub([{ message: 'first', mode: createMode() }]);

            await opencodeRemoteLauncher(session as never);

            expect(harness.permissionCancelReasons).toContain('Prompt finished');
        });

        it('when the user aborts the turn', async () => {
            harness.hangPrompt = true;
            const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
            const launcherPromise = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(harness.events).toContain('prompt:start'));

            await (rpcHandlers.get('abort') as () => Promise<void>)();

            expect(harness.permissionCancelReasons).toContain('User aborted');
            harness.resolvePrompt!();
            session.queue.close();
            await launcherPromise;
        });

        it('when the session ends', async () => {
            const { session } = createSessionStub([]);

            await opencodeRemoteLauncher(session as never);

            expect(harness.permissionCancelReasons).toContain('Session ended');
        });

        it('when the process is asked to shut down (archive, SIGTERM)', async () => {
            harness.hangPrompt = true;
            const { session, killHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
            const launcherPromise = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(harness.events).toContain('prompt:start'));
            expect(killHandlers).toHaveLength(1);

            await killHandlers[0]!();

            expect(harness.permissionCancelReasons).toContain('Session terminated');
            harness.resolvePrompt!();
            session.queue.close();
            await launcherPromise;
        });
    });
});

describe('selectAbortStatusMessage', () => {
    // Pure-logic unit tests for handleAbort()'s final decision, extracted
    // specifically because opencodeRemoteLauncher.test.ts's harness has no
    // way to observe MessageBuffer/Ink content — the launcher instance
    // itself is never exposed to tests, only the session stub and the exit
    // reason. These exercise the exact same decision handleAbort() makes,
    // driven by re-read (not snapshotted) state, without needing any of
    // that launcher/Ink machinery.

    it('a plain Stop with a compact still running (not yet aborted) reports the waiting message and does not clear thinking', () => {
        const decision = selectAbortStatusMessage({
            hasCompactInFlight: true,
            leavingRemote: false,
            compactAborted: false
        });

        expect(decision.shouldClearThinking).toBe(false);
        // Must actually tell the user how to leave, not just that they're stuck.
        expect(decision.message).toContain('waiting for the in-progress compaction');
        expect(decision.message.toLowerCase()).toMatch(/switch|exit/);
    });

    it('switch-to-local/exit (leavingRemote=true) with a compact in flight reports "Turn aborted" and clears thinking, even before the abort() call is reflected in the signal', () => {
        // Mirrors handleAbort()'s actual call: it reads leavingRemote
        // directly (not compactAborted) to decide this branch, since the
        // real call chain always aborts the controller synchronously before
        // reaching this decision when leavingRemote is true — this input
        // combination (leavingRemote=true, compactAborted=false) simply
        // proves the decision doesn't depend on compactAborted once
        // leavingRemote is true.
        const decision = selectAbortStatusMessage({
            hasCompactInFlight: true,
            leavingRemote: true,
            compactAborted: false
        });

        expect(decision).toEqual({ message: 'Turn aborted', shouldClearThinking: true });
    });

    it('no compact in flight reports "Turn aborted" regardless of leavingRemote', () => {
        expect(selectAbortStatusMessage({ hasCompactInFlight: false, leavingRemote: false, compactAborted: false }))
            .toEqual({ message: 'Turn aborted', shouldClearThinking: true });
        expect(selectAbortStatusMessage({ hasCompactInFlight: false, leavingRemote: true, compactAborted: false }))
            .toEqual({ message: 'Turn aborted', shouldClearThinking: true });
    });

    it('a compact already aborted by an interleaved leavingRemote=true call reports "Turn aborted" for a subsequent plain-Stop continuation reading the re-checked state — this is the RPC-overlap message-ordering fix', () => {
        // Reproduces the exact scenario the previous round's fix addressed:
        // Stop's continuation resumes (leavingRemote=false, as originally
        // called) *after* an interleaved switch-to-local call already
        // aborted the same controller. Re-reading `compactAborted` (true
        // here) rather than trusting a stale "was it aborted when I
        // started" snapshot is what makes this resolve to "Turn aborted"
        // instead of a now-inaccurate "still waiting" message that would
        // appear confusingly after switch's own "Turn aborted" already
        // printed.
        const decision = selectAbortStatusMessage({
            hasCompactInFlight: true,
            leavingRemote: false,
            compactAborted: true
        });

        expect(decision).toEqual({ message: 'Turn aborted', shouldClearThinking: true });
    });

    it('sends the round summary before ready after a prompt settles', async () => {
        const { session, sentAgentMessages, sessionEvents, deliveryEvents } = createSessionStub([{ message: 'round prompt', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(roundSummaryHarness.snapshotCalls).toHaveLength(1);
        expect(roundSummaryHarness.summaryCalls).toEqual([expect.objectContaining({ promptText: expect.stringContaining('round prompt') })]);
        expect(sentAgentMessages).toEqual([expect.objectContaining({ type: 'round-summary' })]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
        expect(deliveryEvents).toEqual(['agent', 'ready']);
    });

    it('reuses the previous post-fetch snapshot instead of blocking a second prompt on another pre-fetch', async () => {
        roundSummaryHarness.snapshotCalls = [];
        roundSummaryHarness.summaryCalls = [];
        const { session } = createSessionStub([
            { message: 'first round', mode: createMode() },
            { message: 'second round', mode: createMode() }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(roundSummaryHarness.summaryCalls.map((call) => call.snapshot.messageIds)).toEqual([[], ['post-1']]);
        expect(roundSummaryHarness.snapshotCalls).toHaveLength(1);
        expect(roundSummaryHarness.summaryCalls).toHaveLength(2);
    });

    it('recaptures after an explicit compact invalidates the previous post-fetch snapshot', async () => {
        roundSummaryHarness.snapshotCalls = [];
        roundSummaryHarness.summaryCalls = [];
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session } = createSessionStub([
            { message: 'first round', mode: createMode('ollama/x') },
            { message: '', mode: createCompactMode('ollama/x') },
            { message: 'second round', mode: createMode('ollama/x') }
        ]);

        await opencodeRemoteLauncher(session as never);

        expect(compactHarness.calls).toHaveLength(1);
        expect(roundSummaryHarness.snapshotCalls).toHaveLength(2);
        expect(roundSummaryHarness.summaryCalls.map((call) => call.snapshot.messageIds)).toEqual([[], []]);
    });

    it('keeps prompt completion and ready when post-fetch summary aggregation fails', async () => {
        roundSummaryHarness.summary = null;
        const { session, sentAgentMessages, sessionEvents } = createSessionStub([{ message: 'no summary', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(sentAgentMessages).toEqual([]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
    });
    it('keeps the dequeued prompt and ready when pre-prompt snapshot metadata throws', async () => {
        roundSummaryHarness.snapshotImpl = async () => {
            throw new TypeError('malformed optional message metadata');
        };
        const promptCountBefore = harness.promptCount;
        const { session, sentAgentMessages, sessionEvents } = createSessionStub([
            { message: 'prompt survives malformed snapshot', mode: createMode() }
        ]);

        try {
            await opencodeRemoteLauncher(session as never);
        } finally {
            roundSummaryHarness.snapshotImpl = null;
        }

        expect(harness.promptCount).toBe(promptCountBefore + 1);
        expect(JSON.stringify(harness.promptContents)).toContain('prompt survives malformed snapshot');
        expect(sentAgentMessages).toEqual([]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
    });

    it('keeps ready unblocked when a summary fetch never settles', async () => {
        roundSummaryHarness.summaryImpl = () => new Promise<unknown>(() => {});
        const { session, sentAgentMessages, sessionEvents } = createSessionStub([{ message: 'stalled summary', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(sentAgentMessages).toEqual([]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
    });

    it('preserves queued prompts when Stop arrives during post-prompt native transcript refresh', async () => {
        const transcriptRead: { release: (() => void) | null } = { release: null };
        let readHeld = false;
        harness.transcriptFetchImpl = async () => {
            if (!readHeld && harness.events.includes('prompt:end')) {
                readHeld = true;
                return new Promise<Response>((resolve) => {
                    transcriptRead.release = () => resolve(Response.json([]));
                });
            }
            return Response.json([]);
        };
        const addMessage = vi.spyOn(MessageBuffer.prototype, 'addMessage');
        const { session, rpcHandlers } = createSessionStub([
            { message: 'first prompt before transcript read', mode: createMode() }
        ], { keepOpen: true });
        const launchPromise = opencodeRemoteLauncher(session as never);
        while (!transcriptRead.release || !rpcHandlers.has(RPC_METHODS.Abort)) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        session.queue.push('queued after transcript read', createMode());
        await (rpcHandlers.get(RPC_METHODS.Abort) as () => Promise<void>)();
        transcriptRead.release();
        for (let attempt = 0; attempt < 50 && !JSON.stringify(harness.promptContents).includes('queued after transcript read'); attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        session.queue.close();
        await launchPromise;
        try {
            expect(JSON.stringify(harness.promptContents)).toContain('queued after transcript read');
            expect(harness.cancelPrompt).not.toHaveBeenCalled();
            expect(addMessage).not.toHaveBeenCalledWith('Turn aborted', 'status');
        } finally {
            addMessage.mockRestore();
        }
    });

    it('excludes native transcript read latency from round prompt duration', async () => {
        let clock = 0;
        const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
        harness.promptImpl = async () => { clock = 25; };
        harness.transcriptFetchImpl = async () => {
            if (harness.events.includes('prompt:end')) clock = 5025;
            return Response.json([]);
        };
        const { session } = createSessionStub([{ message: 'duration before transcript read', mode: createMode() }]);
        try {
            await opencodeRemoteLauncher(session as never);
            expect(roundSummaryHarness.summaryCalls[0]?.durationMs).toBe(25);
        } finally {
            now.mockRestore();
        }
    });

    it('plain Stop during post-prompt summary settlement preserves the queued next prompt without reporting a false abort', async () => {
        roundSummaryHarness.summaryImpl = ({ promptText }) => {
            return promptText.includes('completed first prompt')
                ? new Promise<unknown>(() => {})
                : Promise.resolve(null);
        };
        const addMessage = vi.spyOn(MessageBuffer.prototype, 'addMessage');
        const { session, rpcHandlers } = createSessionStub([
            { message: 'completed first prompt', mode: createMode() }
        ], { keepOpen: true });

        const launchPromise = opencodeRemoteLauncher(session as never);
        while (
            !rpcHandlers.has(RPC_METHODS.Abort)
            || !roundSummaryHarness.summaryCalls.some(({ promptText }) => promptText.includes('completed first prompt'))
        ) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(harness.events).toContain('prompt:end');

        session.queue.push('queued second prompt', createMode());
        const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await abortHandler!();
        for (let attempt = 0; attempt < 50 && !JSON.stringify(harness.promptContents).includes('queued second prompt'); attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        session.queue.close();
        await launchPromise;

        expect(JSON.stringify(harness.promptContents)).toContain('queued second prompt');
        expect(harness.cancelPrompt).not.toHaveBeenCalled();
        expect(addMessage).not.toHaveBeenCalledWith('Turn aborted', 'status');
        addMessage.mockRestore();
    });

    it('plain Stop during post-prompt summary settlement does not leave the dequeue loop spinning on an aborted signal', async () => {
        roundSummaryHarness.summaryImpl = ({ promptText }) => {
            return promptText.includes('completed first prompt')
                ? new Promise<unknown>(() => {})
                : Promise.resolve(null);
        };
        const { session, rpcHandlers } = createSessionStub([
            { message: 'completed first prompt', mode: createMode() }
        ], { keepOpen: true });
        // An aborted dequeue signal resolves immediately; a loop that keeps
        // re-reading it never yields to timers. Trip the spin instead of hanging.
        const realWait = session.queue.waitForMessagesAndGetAsString.bind(session.queue);
        let abortedWaits = 0;
        vi.spyOn(session.queue, 'waitForMessagesAndGetAsString').mockImplementation(async (signal?: AbortSignal) => {
            if (signal?.aborted && ++abortedWaits > 200) throw new Error('dequeue loop is spinning on an aborted signal');
            return realWait(signal);
        });

        const launchPromise = opencodeRemoteLauncher(session as never);
        while (
            !rpcHandlers.has(RPC_METHODS.Abort)
            || !roundSummaryHarness.summaryCalls.some(({ promptText }) => promptText.includes('completed first prompt'))
        ) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        session.queue.push('queued second prompt', createMode());
        const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined;
        await abortHandler!();
        for (let attempt = 0; attempt < 50 && !JSON.stringify(harness.promptContents).includes('queued second prompt'); attempt++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        session.queue.close();
        await launchPromise;

        expect(abortedWaits).toBeLessThan(5);
        expect(JSON.stringify(harness.promptContents)).toContain('queued second prompt');
        expect(harness.cancelPrompt).not.toHaveBeenCalled();
    });

    it('attempts and delivers a summary after a caught prompt error', async () => {
        harness.promptImpl = async () => { throw new Error('fixture prompt failure'); };
        roundSummaryHarness.summaryImpl = async () => ({
            usage: { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            modelUsage: { 'openai/gpt-5.4': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
            numTurns: 1,
            durationMs: 10
        });
        const { session, agentMessages, sessionEvents } = createSessionStub([{ message: 'error summary', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);
        expect(roundSummaryHarness.snapshotCalls.length).toBeGreaterThan(0);
        expect(roundSummaryHarness.summaryCalls.length).toBeGreaterThan(0);

        expect(agentMessages).toEqual([
            expect.objectContaining({ type: 'error' }),
            expect.objectContaining({ type: 'round-summary' })
        ]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
    });


    it('keeps native instructions for the first actual prompt after a snapshot Abort', async () => {
        roundSummaryHarness.snapshotCalls = []
        harness.promptCount = 0
        harness.promptContents = []
        let snapshotCount = 0
        let releaseFirstSnapshot: ((value: unknown) => void) | null = null
        roundSummaryHarness.snapshotImpl = () => {
            snapshotCount += 1
            return snapshotCount === 1
                ? new Promise<unknown>((resolve) => { releaseFirstSnapshot = resolve })
                : Promise.resolve({ messageIds: [] })
        }
        const { session, rpcHandlers } = createSessionStub([{ message: 'aborted before prompt', mode: createMode() }], { keepOpen: true })
        const launchPromise = opencodeRemoteLauncher(session as never)
        await vi.waitFor(() => expect(roundSummaryHarness.snapshotCalls).toHaveLength(1))

        const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined
        expect(abortHandler).toBeDefined()
        await abortHandler!()
        session.queue.push('actual second prompt', createMode())
        releaseFirstSnapshot!({ messageIds: [] })
        session.queue.close()
        await launchPromise

        expect(harness.promptCount).toBe(1)
        const text = (harness.promptContents[0] as Array<{ type: string; text?: string }>)[0]?.text
        expect(text).toContain(getOpencodeNativeToolInstruction())
        expect(text).toContain('actual second prompt')
    })

    it('requeues the hub-ACKed batch when a plain Stop lands during the pre-dispatch history read', async () => {
        roundSummaryHarness.snapshotImpl = async () => ({ messageIds: [] })
        harness.promptCount = 0
        harness.promptContents = []
        const { OpencodeConversationHistory } = await import('./conversationHistory')
        let countCalls = 0
        let releaseFirstCount: ((value: number | null) => void) | null = null
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockImplementation(() => {
                countCalls += 1
                return countCalls === 1
                    ? new Promise<number | null>((resolve) => { releaseFirstCount = resolve })
                    : Promise.resolve(null)
            })
        try {
            const { session, rpcHandlers } = createSessionStub([{ message: 'aborted during history read', mode: createMode() }], { keepOpen: true })
            const launchPromise = opencodeRemoteLauncher(session as never)
            await vi.waitFor(() => expect(countCalls).toBe(1))

            const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined
            expect(abortHandler).toBeDefined()
            await abortHandler!()
            // collectBatch already dequeued and hub-ACKed the batch; the Stop
            // settled before the prompt ever started.
            expect(session.queue.pendingLocalIds()).toEqual([])
            releaseFirstCount!(null)
            // A plain Stop preserves not-yet-dispatched input: the dequeued
            // batch must come back as its own turn, not vanish.
            await vi.waitFor(() => expect(harness.promptCount).toBe(1))
            session.queue.close()
            await launchPromise

            expect(harness.promptCount).toBe(1)
            const text = (harness.promptContents[0] as Array<{ type: string; text?: string }>)[0]?.text
            expect(text).toContain('aborted during history read')
        } finally {
            countSpy.mockRestore()
        }
    })

    it('skips the round snapshot and thinking toggle when a plain Stop lands during the inline model switch', async () => {
        harness.promptCount = 0
        harness.promptContents = []
        let releaseModel: (() => void) | undefined
        harness.setModelImpl = () => new Promise<void>((resolve) => { releaseModel = resolve })
        const { session, rpcHandlers, thinkingChangeCalls } = createSessionStub([
            { message: 'first turn', mode: createMode('ollama/exaone:4.5-33b-q8') },
            { message: 'aborted during model switch', mode: createMode('mlx/qwen3:0.6b') }
        ], { keepOpen: true })
        const launchPromise = opencodeRemoteLauncher(session as never)
        let aborted: Promise<void> | undefined
        try {
            await vi.waitFor(() => expect(harness.promptCount).toBe(1))
            await vi.waitFor(() => expect(harness.setModelArgs).toHaveLength(1))
            const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as () => Promise<void>
            aborted = abortHandler()
            await aborted
            releaseModel?.()
            // The dequeued, hub-ACKed batch re-runs as its own turn.
            await vi.waitFor(() => expect(harness.promptCount).toBe(2))
            session.queue.close()
            await launchPromise
            const text = (harness.promptContents[1] as Array<{ type: string; text?: string }>)[0]?.text
            expect(text).toContain('aborted during model switch')
            // The aborted iteration must not run a round-snapshot read or
            // blink thinking for a prompt that never started: the aborted
            // prep adds neither a snapshot call nor a thinking cycle (the
            // middle false is the Stop teardown's thinking clear).
            expect(roundSummaryHarness.snapshotCalls).toHaveLength(1)
            expect(thinkingChangeCalls).toEqual([true, false, false, true, false])
        } finally {
            releaseModel?.()
            harness.setModelImpl = null
            session.queue.close()
            await Promise.all([launchPromise.catch(() => {}), aborted?.catch(() => {})])
        }
    })

    it('keeps native instructions for the first actual prompt after Stop aborts the history read', async () => {
        roundSummaryHarness.snapshotImpl = async () => ({ messageIds: [] })
        harness.promptCount = 0
        harness.promptContents = []
        const { OpencodeConversationHistory } = await import('./conversationHistory')
        let countCalls = 0
        let releaseFirstCount: ((value: number | null) => void) | null = null
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockImplementation(() => {
                countCalls += 1
                return countCalls === 1
                    ? new Promise<number | null>((resolve) => { releaseFirstCount = resolve })
                    : Promise.resolve(null)
            })
        try {
            const { session, rpcHandlers } = createSessionStub([{ message: 'aborted during history read', mode: createMode() }], { keepOpen: true })
            const launchPromise = opencodeRemoteLauncher(session as never)
            await vi.waitFor(() => expect(countCalls).toBe(1))

            const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined
            expect(abortHandler).toBeDefined()
            await abortHandler!()
            session.queue.push('actual second prompt', createMode())
            releaseFirstCount!(null)
            await vi.waitFor(() => expect(harness.promptCount).toBe(1))
            session.queue.close()
            await launchPromise

            expect(harness.promptCount).toBe(1)
            const text = (harness.promptContents[0] as Array<{ type: string; text?: string }>)[0]?.text
            expect(text).toContain(getOpencodeNativeToolInstruction())
            expect(text).toContain('actual second prompt')
        } finally {
            countSpy.mockRestore()
        }
    })

    it('does not start a backend prompt when Switch arrives during the blocking pre-prompt snapshot', async () => {
        roundSummaryHarness.snapshotCalls = []
        harness.promptCount = 0
        let releaseSnapshot: ((value: unknown) => void) | null = null
        roundSummaryHarness.snapshotImpl = () => new Promise<unknown>((resolve) => { releaseSnapshot = resolve })
        const { session, rpcHandlers, sessionEvents } = createSessionStub([{ message: 'snapshot switch', mode: createMode() }])
        const launchPromise = opencodeRemoteLauncher(session as never)
        await vi.waitFor(() => expect(roundSummaryHarness.snapshotCalls).toHaveLength(1))

        const switchHandler = rpcHandlers.get(RPC_METHODS.Switch) as (() => Promise<void>) | undefined
        expect(switchHandler).toBeDefined()
        await switchHandler!()
        releaseSnapshot!({ messageIds: [] })
        session.queue.close()
        await launchPromise

        expect(harness.promptCount).toBe(0)
        expect(sessionEvents).toEqual([])
    })

    it('requeues the hub-ACKed batch when Abort arrives during the blocking pre-prompt snapshot', async () => {
        roundSummaryHarness.snapshotCalls = []
        harness.promptCount = 0
        let releaseSnapshot: ((value: unknown) => void) | null = null
        let snapshotAttempts = 0
        roundSummaryHarness.snapshotImpl = () => {
            snapshotAttempts += 1
            // Only the first (aborted) read parks; the requeued batch's
            // re-dispatch must sail through.
            return snapshotAttempts === 1
                ? new Promise<unknown>((resolve) => { releaseSnapshot = resolve })
                : Promise.resolve({ messageIds: [] })
        }
        const { session, rpcHandlers, sessionEvents } = createSessionStub([{ message: 'snapshot abort', mode: createMode() }], { keepOpen: true })
        const launchPromise = opencodeRemoteLauncher(session as never)
        await vi.waitFor(() => expect(roundSummaryHarness.snapshotCalls).toHaveLength(1))

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined
        expect(abortHandler).toBeDefined()
        await abortHandler!()
        releaseSnapshot!({ messageIds: [] })
        await vi.waitFor(() => expect(harness.promptCount).toBe(1))
        session.queue.close()
        await launchPromise

        expect(harness.promptCount).toBe(1)
        const text = (harness.promptContents[0] as Array<{ type: string; text?: string }>)[0]?.text
        expect(text).toContain('snapshot abort')
        expect(sessionEvents).toEqual([{ type: 'ready' }])
    })

    it('keeps a pre-prompt snapshot batch unconsumed on Stop so a later Cancel reaches the queue instead of running it', async () => {
        roundSummaryHarness.snapshotCalls = []
        harness.promptCount = 0
        const snapshotGate: { release?: (value: unknown) => void } = {}
        const cancelGate: { release?: () => void } = {}
        const heldCancel = new Promise<void>((resolve) => { cancelGate.release = resolve })
        harness.cancelPromptImpl = async () => { await heldCancel }
        roundSummaryHarness.snapshotImpl = () => new Promise<unknown>((resolve) => { snapshotGate.release = resolve })

        const { session, rpcHandlers, emitMessagesConsumedCalls } = createSessionStub(
            [{ message: 'cancelled after snapshot stop', mode: createMode(), localId: 'local-snap-cancel' }],
            { keepOpen: true }
        )
        session.queue.onBatchConsumed = (localIds) => session.client.emitMessagesConsumed(localIds)

        const launchPromise = opencodeRemoteLauncher(session as never)
        try {
            await vi.waitFor(() => expect(roundSummaryHarness.snapshotCalls).toHaveLength(1))
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-snap-cancel')).toBe('in-flight')

            const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined
            expect(abortHandler).toBeDefined()
            const abortPromise = abortHandler!()
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalled())
            snapshotGate.release!({ messageIds: [] })

            // Stop requeues the unsent batch while cancellation settles; the hub row
            // stays unconsumed so a later Cancel reaches the queue and removes it.
            await vi.waitFor(() => expect(session.queue.pendingLocalIds()).toEqual(['local-snap-cancel']))
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-snap-cancel')).toBe(true)
            expect(session.queue.pendingLocalIds()).toEqual([])

            cancelGate.release!()
            await abortPromise
            session.queue.close()
            await launchPromise

            expect(harness.promptCount).toBe(0)
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-snap-cancel')).toBe(false)
        } finally {
            harness.cancelPromptImpl = null
            cancelGate.release?.()
            snapshotGate.release?.({ messageIds: [] })
            session.queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('defers messages-consumed across pre-prompt Stop during history read and commits exactly once at dispatch', async () => {
        roundSummaryHarness.snapshotImpl = async () => ({ messageIds: [] })
        harness.promptCount = 0
        harness.promptContents = []
        const { OpencodeConversationHistory } = await import('./conversationHistory')
        let countCalls = 0
        const countGate: { release?: (value: number | null) => void } = {}
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockImplementation(() => {
                countCalls += 1
                return countCalls === 1
                    ? new Promise<number | null>((resolve) => { countGate.release = resolve })
                    : Promise.resolve(null)
            })

        const { session, rpcHandlers, emitMessagesConsumedCalls } = createSessionStub(
            [{ message: 'deferred prompt', mode: createMode(), localId: 'local-hist-1' }],
            { keepOpen: true }
        )
        session.queue.onBatchConsumed = (localIds) => session.client.emitMessagesConsumed(localIds)

        const launchPromise = opencodeRemoteLauncher(session as never)
        try {
            await vi.waitFor(() => expect(countCalls).toBe(1))
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-hist-1')).toBe('in-flight')

            const abortHandler = rpcHandlers.get(RPC_METHODS.Abort) as (() => Promise<void>) | undefined
            expect(abortHandler).toBeDefined()
            await abortHandler!()
            expect(emitMessagesConsumedCalls).toEqual([])

            countGate.release!(null)
            await vi.waitFor(() => expect(harness.promptCount).toBe(1))
            session.queue.close()
            await launchPromise

            expect(emitMessagesConsumedCalls).toEqual([{ localIds: ['local-hist-1'], options: undefined }])
            expect(session.queue.cancelByLocalId('local-hist-1')).toBe(false)
            const text = (harness.promptContents[0] as Array<{ type: string; text?: string }>)[0]?.text
            expect(text).toContain('deferred prompt')
        } finally {
            countSpy.mockRestore()
            countGate.release?.(null)
            session.queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('releases without consuming when Switch arrives during a blocking pre-prompt read', async () => {
        roundSummaryHarness.snapshotCalls = []
        harness.promptCount = 0
        const snapshotGate: { release?: (value: unknown) => void } = {}
        roundSummaryHarness.snapshotImpl = () => new Promise<unknown>((resolve) => { snapshotGate.release = resolve })

        const { session, rpcHandlers, emitMessagesConsumedCalls } = createSessionStub(
            [{ message: 'switch release', mode: createMode(), localId: 'local-switch-1' }]
        )
        session.queue.onBatchConsumed = (localIds) => session.client.emitMessagesConsumed(localIds)

        const launchPromise = opencodeRemoteLauncher(session as never)
        try {
            await vi.waitFor(() => expect(roundSummaryHarness.snapshotCalls).toHaveLength(1))
            expect(emitMessagesConsumedCalls).toEqual([])

            const switchHandler = rpcHandlers.get(RPC_METHODS.Switch) as (() => Promise<void>) | undefined
            expect(switchHandler).toBeDefined()
            await switchHandler!()
            snapshotGate.release!({ messageIds: [] })
            session.queue.close()
            await launchPromise

            expect(harness.promptCount).toBe(0)
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-switch-1')).toBe(false)
        } finally {
            snapshotGate.release?.({ messageIds: [] })
            session.queue.close()
            await launchPromise.catch(() => {})
        }
    })

    it('releases without consuming when pre-prompt history read throws', async () => {
        roundSummaryHarness.snapshotImpl = async () => ({ messageIds: [] })
        harness.promptCount = 0
        const { OpencodeConversationHistory } = await import('./conversationHistory')
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockRejectedValueOnce(new Error('history failed'))

        const { session, emitMessagesConsumedCalls } = createSessionStub(
            [{ message: 'history error', mode: createMode(), localId: 'local-err-1' }]
        )
        session.queue.onBatchConsumed = (localIds) => session.client.emitMessagesConsumed(localIds)

        try {
            await opencodeRemoteLauncher(session as never)
            expect(harness.promptCount).toBe(0)
            expect(emitMessagesConsumedCalls).toEqual([])
            expect(session.queue.cancelByLocalId('local-err-1')).toBe(false)
        } finally {
            countSpy.mockRestore()
        }
    })
});

function indeterminateError(message: string): Error {
    const error = new Error(message);
    Object.defineProperty(error, ACP_INDETERMINATE_SYMBOL, { value: true });
    return error;
}

describe('opencodeRemoteLauncher mid-turn steer', () => {
    afterEach(async () => {
        harness.events = [];
        harness.cleanupEvents = [];
        harness.promptCount = 0;
        harness.promptContents = [];
        harness.promptImpl = null;
        harness.hangPrompt = false;
        harness.resolvePrompt = null;
        harness.cancelPrompt.mockClear();
        harness.cancelPromptImpl = null;
        harness.disconnectImpl = null;
        harness.thoughtLevelOption = null;
        harness.sessionModelsMetadata = undefined;
        harness.softSteerCalls = [];
        harness.softSteerDispatchError = null;
        harness.deferSoftSteerDispatch = null;
        harness.deferSoftSteer = null;
        harness.softSteerThrow = null;
        harness.deferSteerState = null;
        harness.steerStateCalls = [];
        harness.steerStateResult = true;
        harness.promptGeneration = 1;
        harness.abortSoftSteersCalls = 0;
        harness.promptRequestInFlight = null;
        compactHarness.calls = [];
        compactHarness.markerSnapshot = { markerIds: ['before'] };
        compactHarness.triggerImpl = null;
        compactHarness.resultImpl = null;
        compactHarness.snapshotImpl = null;
        compactHarness.compactionResult = { status: 'success', text: '## Objective\n- Did the thing' };
        harness.detectedVersion = null;
        harness.loopbackListeners = [];
        harness.discoveredPort = null;
        harness.discoveredPassword = null;
        harness.backendPid = 4242;
        harness.createBackendArgs = [];
        harness.v2DiscoveryCalls = [];
        harness.v2PasswordCalls = [];
        harness.servePid = null;
        harness.servePidCalls = [];
        const backendModule = await import('./utils/opencodeBackend');
        for (const name of ['createOpencodeBackend', 'detectOpencodeFlavorVersion', 'discoverOpencodeV2RestPort', 'listLoopbackListeners'] as const) {
            vi.mocked(backendModule[name]).mockClear();
        }
    });

    type SteerSession = ReturnType<typeof createSessionStub>;
    type SteerHandler = (payload: unknown) => Promise<unknown>;

    async function startTurn(opts: {
        firstMessage?: string;
        firstMode?: OpencodeMode;
        holdPrompt?: boolean;
        launcherOptions?: Parameters<typeof opencodeRemoteLauncher>[1];
        runtimeGate?: OpenCodeRuntimeGate;
        prepareSession?: (stub: SteerSession) => void;
    } = {}): Promise<{
        stub: SteerSession;
        handlers: Map<string, (params: unknown) => unknown>;
        releasePrompt: () => void;
        rejectPrompt: (error: Error) => void;
        runPromise: Promise<'switch' | 'exit'>;
    }> {
        let releasePrompt!: () => void;
        let rejectPrompt!: (error: Error) => void;
        if (opts.holdPrompt !== false) {
            harness.promptImpl = () => new Promise<void>((resolve, reject) => {
                releasePrompt = resolve;
                rejectPrompt = reject;
            });
        }
        const mode = opts.firstMode ?? createMode();
        const stub = createSessionStub(
            [{ message: opts.firstMessage ?? 'first', mode, localId: 'first' }],
            { keepOpen: true }
        );
        if (opts.runtimeGate) Object.assign(stub.session, { runtimeGate: opts.runtimeGate });
        opts.prepareSession?.(stub);
        const runPromise = opencodeRemoteLauncher(stub.session as never, opts.launcherOptions);
        await vi.waitFor(() => expect(harness.promptCount).toBe(1));
        // Later prompts fall back to the default auto-resolving prompt, so a
        // release can never strand the loop on a second turn.
        const release = () => {
            harness.promptImpl = null;
            releasePrompt();
        };
        return { stub, handlers: stub.rpcHandlers, releasePrompt: release, rejectPrompt: error => {
            harness.promptImpl = null;
            harness.events.push('prompt:end');
            rejectPrompt(error);
        }, runPromise };
    }

    async function stopTurn(
        stub: SteerSession,
        releasePrompt: () => void,
        runPromise: Promise<'switch' | 'exit'>
    ): Promise<void> {
        releasePrompt();
        stub.session.queue.close();
        await runPromise;
    }

    function steerHandlerOf(stub: SteerSession): SteerHandler {
        return stub.rpcHandlers.get('steer-queued-message') as SteerHandler;
    }

    async function startRejectedDispatchRestore(stub: SteerSession) {
        let rejectDispatch!: (error: Error) => void;
        const dispatched = new Promise<void>((_, reject) => { rejectDispatch = reject; });
        harness.deferSoftSteerDispatch = dispatched;
        harness.deferSoftSteer = dispatched;
        const steering = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.softSteerCalls).toHaveLength(1));
        let releaseState!: () => void;
        harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
        rejectDispatch(new Error('stdin rejected before transmission'));
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
        return { steering, releaseState };
    }

    it('composition: refuses steering under a managed rewind gate before queue reservation', async () => {
        const gate = new OpenCodeRuntimeGate();
        const { stub, releasePrompt, runPromise } = await startTurn({ runtimeGate: gate });
        try {
            gate.block();
            stub.session.queue.push('correction', createMode(), 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toMatchObject({ steered: false });
            expect(stub.session.queue.peekByLocalId('steer')?.message).toBe('correction');
            expect(harness.steerStateCalls).toEqual([]);
            expect(harness.softSteerCalls).toEqual([]);
        } finally {
            gate.release();
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('composition: drains accepted steer ownership before publishing the foreground checkpoint', async () => {
        let releaseSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSteer = resolve; });
        const reconcile = vi.spyOn(OpencodeConversationHistory.prototype, 'reconcileHistory');
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            const readsBeforeCompletion = reconcile.mock.calls.length;
            releasePrompt();
            await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(reconcile.mock.calls.length).toBe(readsBeforeCompletion);
            expect(stub.session.thinking).toBe(true);
            releaseSteer();
            await vi.waitFor(() => expect(stub.session.thinking).toBe(false));
            expect(reconcile.mock.calls.length).toBeGreaterThan(readsBeforeCompletion);
        } finally {
            releaseSteer();
            await stopTurn(stub, releasePrompt, runPromise);
            reconcile.mockRestore();
        }
    });

    it.each(['lost-admission', 'cancelled-writer'] as const)('composition: refuses rewind with an unresolved native steer (%s)', async scenario => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password'; harness.servePid = process.pid;
        let current = [{ id: 'u1', type: 'user', text: 'one' }, { id: 'u2', type: 'user', text: 'two' }];
        let staged: string | undefined;
        let nativeInputId = '';
        let postCount = 0;
        let stageCount = 0;
        const metadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['u1', 'u2'],
                userMessageIds: ['u1', 'u2'], localMessageIds: [] }, conversationHistoryIndexes: { one: 0, two: 1 } };
        harness.clientMetadata = metadata;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            if (url.endsWith('/revert/stage')) { stageCount++; staged = 'u2'; return Response.json({}); }
            if (url.endsWith('/revert/commit')) { current = current.slice(0, 1); staged = undefined; return new Response(null, { status: 204 }); }
            if (url.endsWith('/prompt') && init?.method === 'POST') {
                postCount++; nativeInputId = JSON.parse(String(init.body)).id;
                // Transport loss is not evidence that the native write cannot run later.
                throw new Error('lost admission response');
            }
            if (url.includes('/message?')) return Response.json({ data: current, cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.includes('/message/msg_')) return new Response(null, { status: 404 });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'acp-session-1', ...(staged ? { revert: { messageID: staged } } : {}) } });
        });
        const gate = new OpenCodeRuntimeGate();
        let reportCount = 0;
        const { stub, releasePrompt, runPromise } = await startTurn({ runtimeGate: gate, prepareSession: stub => {
            stub.session.sessionId = 'acp-session-1';
            Object.assign(stub.session.client, { sessionId: `steer-rewind-${scenario}-${Date.now()}`,
                flushMetadata: async () => true, flush: async () => true, refreshMetadata: async () => true, on: vi.fn(), off: vi.fn(),
                reportOpenCodeRewind: async (report: OpenCodeRewindReport): Promise<OpenCodeRewindOperation> => {
                    reportCount++;
                    const operation = { ...report.operation, phase: report.phase === 'applied' ? 'committed' as const : report.phase };
                    harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation,
                        ...(report.phase === 'applied' ? { opencodeHistoryCheckpoint: report.checkpoint, conversationHistoryIndexes: report.indexes } : {}) };
                    return operation;
                } });
        } });
        try {
            const workerId = harness.clientMetadata!.opencodeWorkerId as string;
            current.push({ id: 'u3', type: 'user', text: 'first' });
            stub.session.queue.push('correction', createMode(), 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toMatchObject({ steered: false });
            expect(postCount).toBe(1);
            expect(nativeInputId).toMatch(/^msg_/);
            if (scenario === 'cancelled-writer') {
                // Explicit HAPI resolution does not fence a lost native POST.
                expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);
                await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            }
            releasePrompt();
            await vi.waitFor(() => expect(stub.session.thinking).toBe(false));
            const operation: OpenCodeRewindOperation = { operationId: 'unresolved-native-steer', nativeSessionId: 'acp-session-1',
                nativeMessageId: 'u2', workerId, workerPid: (harness.clientMetadata!.opencodeWorkerProcess as { pid: number } | undefined)?.pid ?? process.pid,
                workerStartMarker: (harness.clientMetadata!.opencodeWorkerProcess as { startMarker: string } | undefined)?.startMarker ?? getProcessStartMarker(process.pid)!, requestedLocalId: 'two', cutoffSeq: 2, sourceEpoch: 0, sourceMaxSeq: 3,
                reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved' };
            harness.clientMetadata!.opencodeRewind = operation;
            const result = await (stub.rpcHandlers.get('rewind-conversation') as (p: unknown) => Promise<unknown>)({
                messageLocalId: 'two', opencodeRewind: operation
            }).catch(error => ({ success: false, error: String(error) }));
            expect(result).toMatchObject({ success: false, error: expect.stringMatching(/busy|idle/) });
            expect(stageCount).toBe(0);
            expect(reportCount).toBe(1); // Definite local refusal is reported without native mutation.
            expect(current.map(row => row.id)).toEqual(['u1', 'u2', 'u3']);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally {
            gate.release();
            await stopTurn(stub, releasePrompt, runPromise);
            nativeFetch.mockRestore();
        }
    });

    it.each([true, false])('advertises v2 steering only with REST discovery=%s', async (discovered) => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = discovered ? 48274 : null;
        harness.discoveredPassword = discovered ? 'synthetic-password' : null;
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            expect(harness.createBackendArgs.at(-1)?.majorVersion).toBe('v2');
            expect(harness.events).toContain('prompt:start');
            expect(harness.events).not.toContain('prompt:end');
            expect(stub.steeringActiveCalls.includes(true)).toBe(discovered);
        } finally {
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each([false])('rejects v2 steering before reserving the queued row with REST discovery=%s', async (discovered) => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        harness.detectedVersion = 'v2';
        harness.discoveredPort = discovered ? 48274 : null;
        harness.discoveredPassword = discovered ? 'synthetic-password' : null;
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            const queued = stub.session.queue.peekByLocalId('steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
                steered: false, error: 'OpenCode v2 internal API unavailable'
            });
            expect(stub.session.queue.peekByLocalId('steer')).toBe(queued);
            expect(harness.steerStateCalls).toEqual([]);
            expect(harness.softSteerCalls).toEqual([]);
            expect(receipt).not.toHaveBeenCalled();
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(stub.steerIndeterminateCalls).toEqual([]);
            expect(harness.cancelPrompt).not.toHaveBeenCalled();
        } finally {
            receipt.mockRestore();
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['v1', 'v2'] as const)('%s preserves queued inputs until native Stop settles, then drains each batch once', async version => {
        harness.detectedVersion = version;
        let releaseAbort!: () => void;
        harness.cancelPromptImpl = () => new Promise<void>(resolve => { releaseAbort = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const batches: string[][] = [];
        stub.session.queue.onBatchConsumed = ids => { batches.push(ids); };
        let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('queued before Stop', createMode(), 'before');
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(releaseAbort).toBeTypeOf('function'));
            stub.session.queue.pushIsolated('queued during Stop', createMode(), 'during');
            // The loop stays inside the unsettled turn, so nothing dequeues
            // while the native cancellation is pending.
            expect(harness.promptCount).toBe(1);
            expect(batches).toEqual([]);
            expect(stub.session.queue.pendingLocalIds()).toEqual(['before', 'during']);
            releaseAbort(); await aborting;
            // A plain Stop preserves queued input: both items are still
            // pending and drain as their own turns once the loop is free.
            expect(stub.session.queue.pendingLocalIds()).toEqual(['before', 'during']);
            releasePrompt();
            await vi.waitFor(() => expect(harness.promptCount).toBe(3));
            expect(harness.promptContents.slice(1)).toEqual([
                [{ type: 'text', text: 'queued before Stop' }],
                [{ type: 'text', text: 'queued during Stop' }]
            ]);
            expect(batches).toEqual([['before'], ['during']]);
        } finally {
            releaseAbort?.(); harness.cancelPromptImpl = null; await aborting;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['v1', 'v2'] as const)('%s keeps the loop running with its queued input when the native Stop is rejected', async version => {
        harness.detectedVersion = version;
        let rejectAbort!: () => void;
        harness.cancelPromptImpl = () => new Promise<void>((_resolve, reject) => { rejectAbort = () => reject(new Error('cancel failed')); });
        const { stub, releasePrompt, runPromise } = await startTurn();
        // A loop left on the aborted dequeue signal never yields; trip the spin.
        const realWait = stub.session.queue.waitForMessagesAndGetAsString.bind(stub.session.queue);
        let abortedWaits = 0;
        vi.spyOn(stub.session.queue, 'waitForMessagesAndGetAsString').mockImplementation(async (signal?: AbortSignal) => {
            if (signal?.aborted && ++abortedWaits > 200) throw new Error('dequeue loop is spinning on an aborted signal');
            return realWait(signal);
        });
        let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('queued before Stop', createMode(), 'before');
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            const rejection = expect(aborting).rejects.toThrow('cancel failed');
            await vi.waitFor(() => expect(rejectAbort).toBeTypeOf('function'));
            releasePrompt(); rejectAbort(); await rejection;
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(harness.promptContents.slice(1)).toEqual([[{ type: 'text', text: 'queued before Stop' }]]);
            expect(abortedWaits).toBeLessThan(5);
        } finally {
            rejectAbort?.(); harness.cancelPromptImpl = null; await aborting?.catch(() => {});
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['v1', 'v2'] as const)('%s clears unsent queued input on terminal switch after native cancellation', async version => {
        harness.detectedVersion = version;
        let releaseAbort!: () => void;
        harness.cancelPromptImpl = () => new Promise<void>(resolve => { releaseAbort = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let switching: Promise<void> | undefined;
        try {
            stub.session.queue.push('queued before switch', createMode(), 'before');
            switching = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
            await vi.waitFor(() => expect(releaseAbort).toBeTypeOf('function'));
            expect(stub.session.queue.pendingLocalIds()).toEqual(['before']);
            releaseAbort(); await switching;
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            releasePrompt();
            await runPromise;
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseAbort?.(); harness.cancelPromptImpl = null; await switching;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('preserves a queued input that becomes dequeuable while the native cancellation is pending', async () => {
        harness.detectedVersion = 'v1';
        const { OpencodeConversationHistory } = await import('./conversationHistory');
        let countCalls = 0;
        const countGate: { release: ((value: number | null) => void) | null } = { release: null };
        const countSpy = vi.spyOn(OpencodeConversationHistory.prototype, 'getNativeUserMessageCount')
            .mockImplementation(() => {
                countCalls += 1;
                if (countCalls === 2) {
                    return new Promise<number | null>(resolve => { countGate.release = resolve; });
                }
                return Promise.resolve(null);
            });
        let releaseAbort!: () => void;
        const nativeCancellation = new Promise<void>(resolve => { releaseAbort = resolve; });
        harness.cancelPromptImpl = () => nativeCancellation;
        const { stub, releasePrompt, runPromise } = await startTurn();
        const batches: string[][] = [];
        stub.session.queue.onBatchConsumed = ids => { batches.push(ids); };
        try {
            stub.session.queue.push('follow-up', createMode(), 'follow-up');
            const aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledOnce());
            // The turn settles while the Stop is still parked on the native
            // cancellation, making the preserved input dequeuable mid-Stop.
            releasePrompt();
            await vi.waitFor(() => expect(harness.events.filter(event => event === 'prompt:end').length).toBe(1));
            await new Promise<void>(resolve => setImmediate(resolve));
            // Mid-Stop the loop must not have shifted or ACKed the row: its
            // cancellation-idle fence parks the dequeue until the Stop settles.
            expect(batches).toEqual([]);
            releaseAbort();
            await aborting;
            await vi.waitFor(() => expect(countGate.release).toBeTypeOf('function'));
            countGate.release!(null);
            // After the Stop settles, the preserved input drains as its own turn.
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(batches).toEqual([['follow-up']]);
            expect(harness.promptContents.slice(1)).toEqual([
                [{ type: 'text', text: 'follow-up' }]
            ]);
        } finally {
            releaseAbort(); harness.cancelPromptImpl = null; countGate.release?.(null);
            countSpy.mockRestore();
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['switch', 'exit'] as const)('v2 direct %s clears an in-flight steer with one post-drain reset', async reason => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const reset = vi.spyOn(stub.session.queue, 'reset');
        let releaseState!: () => void;
        let leaving: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            // Park the cancellation restore's durable 'queued' persist so the
            // steer is still in flight while the terminal's drain runs.
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            leaving = reason === 'switch'
                ? (stub.rpcHandlers.get('switch') as () => Promise<void>)()
                : Promise.resolve(terminalHandlers.onExit());
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            expect(cancelled).toBe(true);
            releaseState();
            await leaving;
            // The terminal's reset must land after the restore drain: the
            // proven-cancelled steer is cleared, not bounced back into the
            // queue (which would send a switch straight back to remote mode).
            expect(reset).toHaveBeenCalledExactlyOnceWith({ preserveDispatchingReservations: true });
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe(reason);
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseState?.(); harness.deferSteerState = null; await leaving;
            await stopTurn(stub, releasePrompt, runPromise); nativeFetch.mockRestore(); setup.mockRestore();
        }
    });

    it.each(['switch', 'exit'] as const)('v2 %s leaves a pre-dispatch parked steer out of the queue', async reason => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseState!: () => void;
        let leaving: Promise<void> | undefined;
        try {
            // Park the steer's durable 'dispatching' persist: the reservation
            // is taken, but no native entry exists yet (pre-v2Steers).
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            stub.session.queue.push('correction', createMode(), 'steer');
            const steering = steerHandlerOf(stub)({ localId: 'steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'dispatching' }));
            leaving = reason === 'switch'
                ? (stub.rpcHandlers.get('switch') as () => Promise<void>)()
                : Promise.resolve(terminalHandlers.onExit());
            await leaving;
            releaseState();
            expect(await steering).toEqual({ steered: false, error: 'Active turn changed' });
            // The terminal must not re-admit the parked steer after its reset.
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe(reason);
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseState?.(); harness.deferSteerState = null; await leaving;
            await stopTurn(stub, releasePrompt, runPromise); setup.mockRestore();
        }
    });

    it('v2 plain Stop that fails the native cancel still restores a proven-cancelled steer', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        let rejectAbort!: (error: Error) => void;
        const nativeCancellation = new Promise<void>((_resolve, reject) => { rejectAbort = reject; });
        harness.cancelPromptImpl = () => nativeCancellation;
        const { stub, releasePrompt, runPromise } = await startTurn();
        let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledOnce());
            rejectAbort(new Error('cancel failed'));
            await expect(aborting).rejects.toThrow('cancel failed');
            // The steer's own cancellation proved 'cancelled' in the inbox, so
            // the failed foreground cancel must not strand it indeterminate.
            expect(stub.steerIndeterminateCalls).toEqual([]);
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            releasePrompt();
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(harness.promptContents.slice(1)).toEqual([[{ type: 'text', text: 'correction' }]]);
        } finally {
            harness.cancelPromptImpl = null;
            aborting?.catch(() => {}); await aborting?.catch(() => {});
            await stopTurn(stub, releasePrompt, runPromise); nativeFetch.mockRestore();
        }
    });

    it.each(['switch', 'exit'] as const)('v2 %s releases a pre-dispatch parked steer reservation and reverts its hub stamp', async reason => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseState!: () => void;
        let leaving: Promise<void> | undefined;
        try {
            // Park the steer's durable 'dispatching' persist: the reservation
            // is taken, but the steer never reached v2Steers.
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            stub.session.queue.push('correction', createMode(), 'steer');
            const steering = steerHandlerOf(stub)({ localId: 'steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'dispatching' }));
            leaving = reason === 'switch'
                ? (stub.rpcHandlers.get('switch') as () => Promise<void>)()
                : Promise.resolve(terminalHandlers.onExit());
            await leaving;
            releaseState();
            expect(await steering).toEqual({ steered: false, error: 'Active turn changed' });
            // Leaving remote undoes the 'dispatching' stamp: the hub row reads
            // like any other queued row the terminal reset dropped.
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            // The held reservation is released, so a later Cancel against the
            // shared local-mode queue does not answer 'in-flight' forever.
            expect(stub.session.queue.cancelByLocalId('steer')).toBe(false);
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe(reason);
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseState?.(); harness.deferSteerState = null; await leaving;
            await stopTurn(stub, releasePrompt, runPromise); setup.mockRestore();
        }
    });

    it('v2 terminal joining a Stop whose performAbort rejects still resets the queue and wakes the loop', async () => {
        harness.detectedVersion = 'v2';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        let rejectAbort!: (error: Error) => void;
        const nativeCancellation = new Promise<void>((_resolve, reject) => { rejectAbort = reject; });
        harness.cancelPromptImpl = () => nativeCancellation;
        const { stub, releasePrompt, runPromise } = await startTurn();
        const reset = vi.spyOn(stub.session.queue, 'reset');
        const batches: string[][] = [];
        stub.session.queue.onBatchConsumed = ids => { batches.push(ids); };
        let first: Promise<void> | undefined;
        let second: Promise<void> | undefined;
        try {
            stub.session.queue.push('queued before Stop', createMode(), 'before');
            first = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledOnce());
            second = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
            releasePrompt();
            await new Promise<void>(resolve => setImmediate(resolve));
            rejectAbort(new Error('cancel failed'));
            await expect(first).rejects.toThrow('cancel failed');
            await expect(second).rejects.toThrow('cancel failed');
            // The promoted terminal intent must still run the terminal cleanup:
            // one reset clearing the unsent row, and a wake for the idle loop.
            expect(reset).toHaveBeenCalledExactlyOnceWith({ preserveDispatchingReservations: true });
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            expect(batches).toEqual([]);
            expect(await runPromise).toBe('switch');
        } finally {
            harness.cancelPromptImpl = null;
            first?.catch(() => {}); second?.catch(() => {});
            await Promise.allSettled([first, second]);
            await stopTurn(stub, releasePrompt, runPromise); setup.mockRestore();
        }
    });

    it('v1 terminal switch whose performAbort rejects still resets the queue and wakes the loop', async () => {
        harness.detectedVersion = 'v1';
        let rejectAbort!: (error: Error) => void;
        harness.cancelPromptImpl = () => new Promise<void>((_resolve, reject) => { rejectAbort = reject; });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        const launchPromise = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(rpcHandlers.has(RPC_METHODS.Switch)).toBe(true));
        const switchHandler = rpcHandlers.get(RPC_METHODS.Switch) as (() => Promise<void>) | undefined;
        expect(switchHandler).toBeDefined();
        const switching = switchHandler!();
        try {
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledOnce());
            rejectAbort(new Error('cancel failed'));
            await expect(switching).rejects.toThrow('cancel failed');
            // The rejected v1 teardown must still abort the dequeue signal and
            // reset the queue, or the idle loop parks forever on the
            // un-aborted signal and start() never reaches cleanup().
            const settled = await Promise.race([
                launchPromise.then(() => 'exited' as const),
                new Promise<'hung'>(resolve => setTimeout(() => resolve('hung'), 300)),
            ]);
            expect(settled).toBe('exited');
            session.queue.push('late row', createMode(), 'late');
            await new Promise<void>(resolve => setTimeout(resolve, 50));
            // The launcher already left remote mode: the late row stays put.
            expect(session.queue.pendingLocalIds()).toEqual(['late']);
        } finally {
            harness.cancelPromptImpl = null;
            switching.catch(() => {});
            await Promise.race([
                launchPromise.catch(() => {}),
                new Promise(resolve => setTimeout(resolve, 500)),
            ]);
        }
    });

    it('v2 Stop landing during a rejected steer restore does not emit a false indeterminate', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let releasePost!: () => void;
        const heldPost = new Promise<Response>(resolve => { releasePost = () => resolve(new Response(null, { status: 422 })); });
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
            if (init?.method === 'POST') return heldPost;
            return new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseState!: () => void;
        let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            const steering = steerHandlerOf(stub)({ localId: 'steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'dispatching' }));
            // Park the rejected branch's durable 'queued' persist mid-restore.
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            releasePost();
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            releaseState();
            expect(await steering).toEqual({ steered: false, error: 'OpenCode rejected steering input' });
            await aborting;
            // One restore ran; the Stop must not have raced a second one into
            // a false indeterminate report for a cleanly restored row.
            expect(stub.steerIndeterminateCalls).toEqual([]);
            expect(stub.session.queue.pendingLocalIds()).toEqual(['steer']);
            releasePrompt();
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(harness.promptContents.slice(1)).toEqual([[{ type: 'text', text: 'correction' }]]);
        } finally {
            releaseState?.(); harness.deferSteerState = null;
            aborting?.catch(() => {}); await aborting?.catch(() => {});
            await stopTurn(stub, releasePrompt, runPromise); nativeFetch.mockRestore();
        }
    });

    it('preserves an origin-indeterminate steer reservation across terminal switch', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();
        let steering2: Promise<unknown> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            // Steer #1 ends indeterminate: the reservation is retained.
            const indeterminate = new Error('ACP transport closed');
            Object.defineProperty(indeterminate, ACP_INDETERMINATE_SYMBOL, { value: true });
            harness.softSteerThrow = indeterminate;
            await expect(steerHandlerOf(stub)({ localId: 'steer' }))
                .resolves.toEqual({ steered: false, error: 'Steer outcome is being reconciled' });
            harness.softSteerThrow = null;
            expect(stub.steerIndeterminateCalls).toEqual([['steer']]);

            // Steer #2 retries the retained reservation; park its durable
            // 'dispatching' stamp so the terminal switch lands mid-retry.
            let releaseStamp!: () => void;
            harness.deferSteerState = new Promise<void>(resolve => { releaseStamp = resolve; });
            steering2 = steerHandlerOf(stub)({ localId: 'steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls.filter(c => c.state === 'dispatching')).toHaveLength(2));
            const switching = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
            await new Promise<void>(resolve => setImmediate(resolve));
            releaseStamp();
            expect(await steering2).toEqual({ steered: false, error: 'Active turn changed' });
            await switching;
            // The origin-indeterminate reservation survives the terminal
            // reset for explicit Cancel/Retry in local mode, and the hub
            // stamp was reverted to 'indeterminate' — not deleted with a
            // stuck 'dispatching'.
            expect(stub.steerIndeterminateCalls).toEqual([['steer'], ['steer']]);
            expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe('switch');
        } finally {
            harness.deferSteerState = null;
            harness.softSteerThrow = null;
            releasePrompt();
            stub.session.queue.close();
            await Promise.all([runPromise.catch(() => {}), steering2?.catch(() => {})]);
        }
    });

    it('v2 switch landing during a rejected steer restore reports the terminal drop, not indeterminate', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let releasePost!: () => void;
        const heldPost = new Promise<Response>(resolve => { releasePost = () => resolve(new Response(null, { status: 422 })); });
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
            if (init?.method === 'POST') return heldPost;
            return new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseState!: () => void;
        let switching: Promise<void> | undefined;
        let steering: Promise<unknown> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            steering = steerHandlerOf(stub)({ localId: 'steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'dispatching' }));
            // Park the rejected branch's durable 'queued' persist mid-restore.
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            releasePost();
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            // The terminal lands while the persist is parked: the row is
            // definitively rejected AND cleanly dropped — never indeterminate.
            switching = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
            releaseState();
            expect(await steering).toEqual({ steered: false, error: 'Active turn changed' });
            await switching;
            expect(stub.steerIndeterminateCalls).toEqual([]);
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe('switch');
        } finally {
            releaseState?.(); harness.deferSteerState = null;
            await Promise.all([switching?.catch(() => {}), steering?.catch(() => {}) as Promise<unknown>]);
            await stopTurn(stub, releasePrompt, runPromise); nativeFetch.mockRestore();
        }
    });

    it.each([
        ['switch', 'Stop first'], ['switch', 'terminal first'],
        ['exit', 'Stop first'], ['exit', 'terminal first']
    ] as const)('v2 coalesced terminal intent clears queued input for %s with %s', async (reason, order) => {
        harness.detectedVersion = 'v2';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        let releaseAbort!: () => void;
        const nativeCancellation = new Promise<void>(resolve => { releaseAbort = resolve; });
        harness.cancelPromptImpl = () => nativeCancellation;
        const { stub, releasePrompt, runPromise } = await startTurn();
        const batches: string[][] = [];
        stub.session.queue.onBatchConsumed = ids => { batches.push(ids); };
        const reset = vi.spyOn(stub.session.queue, 'reset');
        let first: Promise<void> | undefined;
        let second: Promise<void> | undefined;
        try {
            const abort = stub.rpcHandlers.get('abort') as () => Promise<void>;
            const terminal = reason === 'switch'
                ? stub.rpcHandlers.get('switch') as () => Promise<void>
                : async () => { await terminalHandlers.onExit(); };
            stub.session.queue.push('queued before cancellation', createMode(), 'before');
            first = order === 'Stop first' ? abort() : terminal();
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledOnce());
            second = order === 'Stop first' ? terminal() : abort();
            stub.session.queue.push('queued during cancellation', createMode(), 'during');
            releasePrompt();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(harness.cancelPrompt).toHaveBeenCalledOnce();
            expect(reset).not.toHaveBeenCalled();
            expect(batches).toEqual([]);
            expect(harness.promptCount).toBe(1);
            releaseAbort(); await Promise.all([first, second]);
            expect(await runPromise).toBe(reason);
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            expect(reset).toHaveBeenCalledExactlyOnceWith({ preserveDispatchingReservations: true });
            expect(harness.cancelPrompt).toHaveBeenCalledOnce();
            expect(batches).toEqual([]);
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseAbort(); harness.cancelPromptImpl = null; await Promise.all([first, second]);
            await stopTurn(stub, releasePrompt, runPromise); setup.mockRestore();
        }
    });

    it.each(['switch', 'exit'] as const)('v2 coalesced terminal intent survives a %s joining the cancellation restore drain', async reason => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        const { RemoteLauncherBase } = await import('@/modules/common/remote/RemoteLauncherBase');
        let terminalHandlers!: import('@/modules/common/remote/RemoteLauncherBase').RemoteLauncherTerminalHandlers;
        const setup = vi.spyOn(RemoteLauncherBase.prototype as unknown as {
            setupTerminal: (handlers: typeof terminalHandlers) => void;
        }, 'setupTerminal').mockImplementation(handlers => { terminalHandlers = handlers; });
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const reset = vi.spyOn(stub.session.queue, 'reset');
        let releaseState!: () => void;
        let aborting: Promise<void> | undefined;
        let leaving: Promise<void> | undefined;
        try {
            stub.session.queue.push('older queued', createMode(), 'older');
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            // The plain owner preserves the queue; the restore's durable
            // 'queued' persist parks until released, before any reset.
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'queued' }));
            expect(cancelled).toBe(true);
            expect(reset).not.toHaveBeenCalled();
            leaving = reason === 'switch'
                ? (stub.rpcHandlers.get('switch') as () => Promise<void>)()
                : Promise.resolve(terminalHandlers.onExit());
            stub.session.queue.push('newer queued', createMode(), 'newer');
            releaseState(); await Promise.all([aborting, leaving]);
            // The joined terminal promotes its cleanup intent: one reset after
            // the shared restore drain clears the restored steer and the
            // unsent sibling.
            expect(reset).toHaveBeenCalledExactlyOnceWith({ preserveDispatchingReservations: true });
            expect(stub.session.queue.pendingLocalIds()).toEqual([]);
            expect(harness.cancelPrompt).toHaveBeenCalledOnce();
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            releasePrompt();
            expect(await runPromise).toBe(reason);
            expect(harness.promptCount).toBe(1);
        } finally {
            releaseState?.(); harness.deferSteerState = null; await Promise.all([aborting, leaving]);
            await stopTurn(stub, releasePrompt, runPromise); nativeFetch.mockRestore(); setup.mockRestore();
        }
    });

    it('v2 durably admits without ACP soft prompt and consumes only its delivered identity', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 48274;
        harness.discoveredPassword = 'synthetic-password';
        let inputId = '';
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
            if (init?.method === 'POST') inputId = JSON.parse(String(init.body)).id;
            const item = { id: inputId, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            return Response.json({ data: init?.method === 'POST' ? item : [item] });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await expect(steerHandlerOf(stub)({ localId: 'v2-steer' })).resolves.toEqual({ steered: true });
            expect(harness.softSteerCalls).toEqual([]);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            const event = harness.eventStreamOptions.at(-1)!.onEvent!;
            event('session.inbox.delivery.changed', { sessionID: 'acp-session-1', inboxID: inputId, delivery: 'steer' });
            event('session.inbox.delivered', { sessionID: 'other-session', inboxID: inputId });
            event('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: 'other-input' });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            event('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: inputId });
            event('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: inputId });
            expect(stub.emitMessagesConsumedCalls).toEqual([{ localIds: ['v2-steer'], options: { steered: true } }]);
            expect(harness.events).not.toContain('prompt:end');
        } finally {
            nativeFetch.mockRestore();
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('keeps inbox receipts and retry progress live while v2 cancellation drains, then closes the stream', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 48274;
        harness.discoveredPassword = 'synthetic-password';
        const actual = await vi.importActual<typeof import('./utils/opencodeEventStream')>('./utils/opencodeEventStream');
        const eventStreamModule = await import('./utils/opencodeEventStream');
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let streamCancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            start(value) { controller = value; },
            cancel() { streamCancelled = true; }
        });
        const push = (type: string, data: Record<string, unknown>) => {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, data })}\n\n`));
        };
        const retry = (attempt: number) => push('session.retry.scheduled', {
            sessionID: 'acp-session-1', attempt, error: { message: 'Fixture rate limit' }
        });
        let subscriptionClosed = false;
        vi.mocked(eventStreamModule.subscribeToOpencodeEvents).mockImplementationOnce(options => {
            expect(options).toMatchObject({ mode: 'v2', sessionId: 'acp-session-1' });
            const subscription = actual.subscribeToOpencodeEvents({
                ...options,
                fetchImpl: async () => new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
            });
            return { close() { subscriptionClosed = true; subscription.close(); } };
        });
        let inputId = '';
        let deleteStarted = false;
        let delivered = false;
        let releaseDelete!: () => void;
        const deleting = new Promise<void>(resolve => { releaseDelete = resolve; });
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') inputId = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') {
                deleteStarted = true;
                await deleting;
                return new Response(null, { status: 204 });
            }
            const item = { id: inputId, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return Response.json({ data: String(url).endsWith('/inbox') ? delivered ? [] : [item]
                : { id: inputId, sessionID: 'acp-session-1', type: 'user', text: 'correction' } });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let switching: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await expect(steerHandlerOf(stub)({ localId: 'v2-steer' })).resolves.toEqual({ steered: true });
            retry(2);
            push('session.inbox.enqueued', { sessionID: 'acp-session-1', inboxID: inputId,
                item: { type: 'user', payload: { text: 'correction' } } });
            retry(2);
            await vi.waitFor(() => expect(stub.claudeSessionMessages).toHaveLength(1));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);

            switching = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
            await vi.waitFor(() => expect(deleteStarted).toBe(true));
            releasePrompt();
            stub.session.queue.close();
            await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
            expect(subscriptionClosed).toBe(false);
            expect(harness.cleanupEvents).not.toContain('cleanup:disconnect');

            // The real parser still feeds both launcher consumers while the
            // native DELETE and foreground drain await the delivery outcome.
            retry(3);
            push('session.step.started', { sessionID: 'acp-session-1' });
            retry(2);
            await vi.waitFor(() => expect(stub.claudeSessionMessages).toHaveLength(3));
            expect(stub.claudeSessionMessages.map(message => (message as { retryAttempt: number }).retryAttempt)).toEqual([1, 2, 1]);
            delivered = true;
            push('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: inputId });
            push('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: inputId });
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['v2-steer'], options: { steered: true } }
            ]));
            releaseDelete();
            await Promise.all([switching, runPromise]);
            expect(subscriptionClosed).toBe(true);
            expect(streamCancelled).toBe(true);
            expect(harness.cleanupEvents).toContain('cleanup:disconnect');
            expect(stub.emitMessagesConsumedCalls).toHaveLength(1);
            expect(harness.softSteerCalls).toEqual([]);
        } finally {
            delivered = true;
            releaseDelete();
            releasePrompt();
            stub.session.queue.close();
            await Promise.all([switching, runPromise]);
            nativeFetch.mockRestore();
        }
    });

    it('v2 recovers a missing delivered event by exact native projection readback', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = '';
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') {
                id = JSON.parse(String(init.body)).id;
                return Response.json({ data: { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } } });
            }
            return Response.json({ data: String(url).endsWith('/inbox') ? [] : { id, sessionID: 'acp-session-1', type: 'user', text: 'correction' } });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([{ localIds: ['v2-steer'], options: { steered: true } }]));
            expect(harness.events).not.toContain('prompt:end');
        } finally { nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 keeps missing delivery evidence unknown and never blindly re-POSTs on Retry', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let posts = 0;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') { posts++; throw new Error('admission response lost'); }
            return String(url).endsWith('/inbox') ? Response.json({ data: [] }) : new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            expect(stub.steerIndeterminateCalls).toContainEqual(['v2-steer']);
            expect(stub.session.queue.cancelByLocalId('v2-steer')).toBe(true);
            // Rehydration after explicit Retry retains original unknown origin.
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            const held = stub.session.queue.takeByLocalId('v2-steer')!;
            stub.session.queue.beginReservationDispatch(held);
            stub.session.queue.markReservationIndeterminate(held);
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            expect(posts).toBe(1);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally { nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 confirms native cancellation before allowing explicit removal', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        let cancel: import('./utils/opencodeV2Steer').OpencodeSteerCancelHandler | null = null;
        const { stub, releasePrompt, runPromise } = await startTurn({ launcherOptions: { onSteerCancelHandlerChange: value => { cancel = value; } } });
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            await expect(cancel!('v2-steer')).resolves.toBe(true);
            expect(cancelled).toBe(true);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(stub.session.queue.cancelByLocalId('v2-steer')).toBe(false);
        } finally { nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 restores a proven cancelled input across overlapping plain Stops', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        let releaseAbort!: () => void;
        harness.cancelPromptImpl = () => new Promise<void>(resolve => { releaseAbort = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const reset = vi.spyOn(stub.session.queue, 'reset');
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            const abort = stub.rpcHandlers.get('abort') as () => Promise<void>;
            const first = abort();
            await vi.waitFor(() => expect(cancelled).toBe(true));
            const second = abort();
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            releaseAbort();
            await Promise.all([first, second]);
            // Plain Stops preserve the queue: no reset runs, and the restore
            // puts the proven-cancelled input back for the next drain.
            expect(reset).not.toHaveBeenCalled();
            expect(stub.session.queue.peekByLocalId('v2-steer')?.message).toBe('correction');
            expect(harness.steerStateCalls).toContainEqual({ localIds: ['v2-steer'], state: 'queued' });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally {
            releaseAbort?.(); harness.cancelPromptImpl = null; nativeFetch.mockRestore();
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('v2 lets delivery win a no-op native cancellation without restoring or double-ACKing', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let delivered = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { delivered = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return Response.json({ data: String(url).endsWith('/inbox') ? delivered ? [] : [item] : { id, sessionID: 'acp-session-1', type: 'user', text: 'correction' } });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            expect(stub.emitMessagesConsumedCalls).toEqual([{ localIds: ['v2-steer'], options: { steered: true } }]);
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            expect(harness.steerStateCalls).not.toContainEqual({ localIds: ['v2-steer'], state: 'queued' });
        } finally { nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 accepts its delivered event before the admission HTTP response without waiting or double delivery', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let releasePost!: () => void;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
            id = JSON.parse(String(init?.body)).id;
            await new Promise<void>(resolve => { releasePost = resolve; });
            return Response.json({ data: { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } } });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            const steering = steerHandlerOf(stub)({ localId: 'v2-steer' });
            await vi.waitFor(() => expect(id).not.toBe(''));
            harness.eventStreamOptions.at(-1)!.onEvent!('session.inbox.delivered', { sessionID: 'acp-session-1', inboxID: id });
            await expect(steering).resolves.toEqual({ steered: true });
            expect(stub.emitMessagesConsumedCalls).toHaveLength(1);
            releasePost();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toHaveLength(1);
        } finally { releasePost?.(); nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 Stop fences a delayed admission before native cancellation and FIFO restoration', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let releasePost!: () => void; let deleted = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') {
                id = JSON.parse(String(init.body)).id;
                await new Promise<void>(resolve => { releasePost = resolve; });
                return Response.json({ data: { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } } });
            }
            if (init?.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }); }
            return String(url).endsWith('/inbox') ? Response.json({ data: [] }) : new Response(null, { status: 404 });
        });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            const steering = steerHandlerOf(stub)({ localId: 'v2-steer' });
            await vi.waitFor(() => expect(id).not.toBe(''));
            const aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(deleted).toBe(false);
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            releasePost();
            await Promise.all([steering, aborting]);
            expect(deleted).toBe(true);
            expect(stub.session.queue.peekByLocalId('v2-steer')?.message).toBe('correction');
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(nativeFetch.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
        } finally { releasePost?.(); nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 pre-admission restoration waits for an overlapping Stop reset', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseState!: () => void; let releaseAbort!: () => void;
        harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
        harness.cancelPromptImpl = () => new Promise<void>(resolve => { releaseAbort = resolve; });
        let steering: Promise<unknown> | undefined; let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            steering = steerHandlerOf(stub)({ localId: 'v2-steer' });
            await vi.waitFor(() => expect(harness.steerStateCalls).toHaveLength(1));
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(releaseAbort).toBeTypeOf('function'));
            releaseState();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            releaseAbort();
            await Promise.all([steering, aborting]);
            expect(stub.session.queue.peekByLocalId('v2-steer')?.message).toBe('correction');
            expect(harness.softSteerCalls).toEqual([]);
        } finally {
            releaseState?.(); releaseAbort?.(); harness.deferSteerState = null; harness.cancelPromptImpl = null;
            await Promise.all([steering, aborting]); await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('v2 retries uncertain native cancellation after later positive admission evidence', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let ready = false; let cancelled = false; let deletes = 0;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') { id = JSON.parse(String(init.body)).id; throw new Error('response lost before write is known'); }
            if (init?.method === 'DELETE') { deletes++; cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            return String(url).endsWith('/inbox') ? Response.json({ data: ready && !cancelled ? [item] : [] }) : new Response(null, { status: 404 });
        });
        let cancel: import('./utils/opencodeV2Steer').OpencodeSteerCancelHandler | null = null;
        const { stub, releasePrompt, runPromise } = await startTurn({ launcherOptions: { onSteerCancelHandlerChange: value => { cancel = value; } } });
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            await expect(cancel!('v2-steer')).resolves.toBe('indeterminate');
            expect(deletes).toBe(0);
            ready = true;
            harness.eventStreamOptions.at(-1)!.onEvent!('session.inbox.enqueued', {
                sessionID: 'acp-session-1', inboxID: id, item: { type: 'user', payload: { text: 'correction' } }
            });
            await expect(cancel!('v2-steer')).resolves.toBe(true);
            expect(deletes).toBe(1);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally { nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise); }
    });

    it('v2 explicit Cancel during queued-state restoration cannot leave a runnable FIFO item', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let cancelled = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') { cancelled = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: cancelled ? [] : [item] }) : new Response(null, { status: 404 });
        });
        let cancel: import('./utils/opencodeV2Steer').OpencodeSteerCancelHandler | null = null;
        const { stub, releasePrompt, runPromise } = await startTurn({ launcherOptions: { onSteerCancelHandlerChange: value => { cancel = value; } } });
        let releaseState!: () => void; let aborting: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
            aborting = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['v2-steer'], state: 'queued' }));
            const cancelling = cancel!('v2-steer');
            releaseState();
            await Promise.all([aborting, expect(cancelling).resolves.toBe(true)]);
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally {
            releaseState?.(); harness.deferSteerState = null; await aborting;
            nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('v2 stall restoration shares the reset barrier of an overlapping user Stop', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let deleted = false; let releaseDelete!: () => void; let releaseStop!: () => void;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') id = JSON.parse(String(init.body)).id;
            if (init?.method === 'DELETE') {
                await new Promise<void>(resolve => { releaseDelete = resolve; });
                deleted = true; return new Response(null, { status: 204 });
            }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            if (init?.method === 'POST') return Response.json({ data: item });
            return String(url).endsWith('/inbox') ? Response.json({ data: deleted ? [] : [item] }) : new Response(null, { status: 404 });
        });
        let cancels = 0;
        harness.cancelPromptImpl = async () => { if (++cancels > 1) await new Promise<void>(resolve => { releaseStop = resolve; }); };
        const { stub, releasePrompt, runPromise } = await startTurn();
        let stopping: Promise<void> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await steerHandlerOf(stub)({ localId: 'v2-steer' });
            harness.stderrHandler!({ type: 'quota_exceeded', message: 'API quota exceeded. Retrying in 30 seconds', raw: 'quota exceeded' });
            await vi.waitFor(() => expect(releaseDelete).toBeTypeOf('function'));
            stopping = (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            await vi.waitFor(() => expect(releaseStop).toBeTypeOf('function'));
            releaseDelete();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            releaseStop(); await stopping;
            expect(stub.session.queue.peekByLocalId('v2-steer')?.message).toBe('correction');
        } finally {
            releaseDelete?.(); releaseStop?.(); harness.cancelPromptImpl = null; await stopping;
            nativeFetch.mockRestore(); await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('cancels and detaches a deferred steer when Stop follows foreground completion', async () => {
        let releaseSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
            releasePrompt();
            await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(false));
            expect(stub.sessionEvents.filter(event => event.type === 'ready')).toEqual([]);
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');
            expect(harness.abortSoftSteersCalls).toBe(1);
            await vi.waitFor(() => expect(stub.steerIndeterminateCalls).toContainEqual(['steer']));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally {
            releaseSteer(); harness.deferSoftSteer = null;
            stub.session.queue.close(); await runPromise;
        }
    });

    it('reconciles a retained unknown v2 steer when Stop follows foreground completion', async () => {
        harness.detectedVersion = 'v2'; harness.discoveredPort = 48274; harness.discoveredPassword = 'test-only';
        let id = ''; let visible = false; let deleted = false; let posts = 0;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
            if (init?.method === 'POST') { posts++; id = JSON.parse(String(init.body)).id; throw new Error('response lost'); }
            if (init?.method === 'DELETE') { deleted = true; return new Response(null, { status: 204 }); }
            const item = { id, sessionID: 'acp-session-1', type: 'user', delivery: 'steer', payload: { text: 'correction' } };
            return String(url).endsWith('/inbox') ? Response.json({ data: visible && !deleted ? [item] : [] }) : new Response(null, { status: 404 });
        });
        roundSummaryHarness.summaryImpl = () => new Promise<unknown>(() => {});
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'v2-steer');
            await expect(steerHandlerOf(stub)({ localId: 'v2-steer' })).resolves.toEqual({ steered: false, error: 'Steer outcome is being reconciled' });
            expect(stub.steerIndeterminateCalls).toContainEqual(['v2-steer']);
            releasePrompt();
            await vi.waitFor(() => expect(roundSummaryHarness.summaryCalls).toHaveLength(1));
            visible = true;
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            expect(deleted).toBe(true);
            expect(posts).toBe(1);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(harness.steerStateCalls).not.toContainEqual({ localIds: ['v2-steer'], state: 'queued' });
            expect(stub.session.queue.peekByLocalId('v2-steer')).toBeNull();
            expect(stub.session.queue.cancelByLocalId('v2-steer')).toBe(true);
        } finally {
            nativeFetch.mockRestore(); stub.session.queue.close(); await runPromise;
        }
    });

    it('injects a compatible queued message into the active turn without cancelling it', async () => {
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>((resolve) => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const mode = createMode();

        stub.session.queue.push('mid-turn correction', mode, 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });

        // Injected into the live ACP session as a concurrent session/prompt.
        expect(harness.softSteerCalls).toEqual([
            { sessionId: 'acp-session-1', content: [{ type: 'text', text: 'mid-turn correction' }] }
        ]);
        // The foreground turn was never cancelled or re-prompted.
        expect(harness.cancelPrompt).not.toHaveBeenCalled();
        expect(harness.promptCount).toBe(1);

        // Consumed ack only after the concurrent prompt settles.
        expect(stub.emitMessagesConsumedCalls).not.toContainEqual(
            expect.objectContaining({ options: { steered: true } })
        );
        releaseSoftSteer();
        await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual(
            { localIds: ['steer'], options: { steered: true } }
        ));
        expect(stub.steerIndeterminateCalls).toEqual([]);
        // Committed: the row is neither restored nor cancellable.
        expect(stub.session.queue.cancelByLocalId('steer')).toBe('consumed');

        harness.deferSoftSteer = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('acknowledges dispatch without waiting for a pending native receipt lookup', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        let releaseReceipt!: () => void;
        const pendingReceipt = new Promise<Array<{ id: string; text: string }>>(resolve => {
            releaseReceipt = () => resolve([{ id: 'accepted', text: 'correction' }]);
        });
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockResolvedValueOnce([]).mockReturnValue(pendingReceipt);
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let response: unknown;
        let steering: Promise<unknown> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            steering = steerHandlerOf(stub)({ localId: 'steer' }).then(result => { response = result; });
            await vi.waitFor(() => expect(receipt).toHaveBeenCalledTimes(2));
            expect(response).toEqual({ steered: true });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            releaseReceipt();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['steer'], options: { steered: true } }
            ]));
        } finally {
            releaseReceipt();
            releaseSoftSteer();
            await steering;
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['delayed persistence', 'transient history failure'] as const)(
        'consumes a proven native receipt after %s before the turn finishes', async (scenario) => {
            const receipts = await import('./utils/opencodeInputReceipt');
            const realNow = Date.now.bind(Date);
            let time: ReturnType<typeof vi.spyOn> | undefined;
            const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
                .mockResolvedValueOnce([])
                .mockImplementationOnce(async () => {
                    if (scenario === 'delayed persistence') {
                        time = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 4_000);
                        return [];
                    }
                    return null;
                })
                .mockResolvedValue([{ id: 'accepted', text: 'correction' }]);
            let releaseSoftSteer!: () => void;
            harness.deferSoftSteer = new Promise<void>(resolve => { releaseSoftSteer = resolve; });
            const { stub, releasePrompt, runPromise } = await startTurn();
            try {
                stub.session.queue.push('correction', createMode(), 'steer');
                await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
                await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                    { localIds: ['steer'], options: { steered: true } }
                ]));
                expect(harness.promptCount).toBe(1);
                expect(harness.events).not.toContain('prompt:end');
                expect(stub.session.queue.cancelByLocalId('steer')).toBe('consumed');
            } finally {
                time?.mockRestore();
                releaseSoftSteer();
                receipt.mockRestore();
                harness.deferSoftSteer = null;
                await stopTurn(stub, releasePrompt, runPromise);
            }
        }
    );

    it('stops receipt polling when an unconfirmed native request fails', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockResolvedValueOnce([]).mockResolvedValue(null);
        let rejectSoftSteer!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((_resolve, reject) => { rejectSoftSteer = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
            await vi.waitFor(() => expect(receipt.mock.calls.length).toBeGreaterThan(1));
            rejectSoftSteer(new Error('provider failed without an input receipt'));
            await vi.waitFor(() => expect(stub.steerIndeterminateCalls).toEqual([['steer']]));
            const reads = receipt.mock.calls.length;
            await new Promise(resolve => setTimeout(resolve, 150));
            expect(receipt).toHaveBeenCalledTimes(reads);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);
        } finally {
            rejectSoftSteer(new Error('cleanup'));
            await stub.rpcHandlers.get('abort')?.({});
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('consumes an input accepted in native history before its concurrent prompt completes', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const text = 'mid-turn correction';
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockResolvedValueOnce([{ id: 'existing-user', text: 'different earlier input' }])
            .mockResolvedValue([{ id: 'existing-user', text: 'different earlier input' }, { id: 'new-user', text }]);
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>((resolve) => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push(text, createMode(), 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
            expect(stub.emitMessagesConsumedCalls).toContainEqual({ localIds: ['steer'], options: { steered: true } });
            expect(stub.session.queue.cancelByLocalId('steer')).toBe('consumed');
            expect(harness.cancelPrompt).not.toHaveBeenCalled();
            releaseSoftSteer();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls.filter(c => c.localIds.includes('steer'))).toHaveLength(1));
        } finally {
            releaseSoftSteer();
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('does not restore an input accepted by native history when the prompt later fails', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ id: 'native-user', text: 'correction' }]);
        let rejectSoftSteer!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((_resolve, reject) => { rejectSoftSteer = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            rejectSoftSteer(new Error('provider failed after accepting input'));
            await stopTurn(stub, releasePrompt, runPromise);
            expect(harness.steerStateCalls).not.toContainEqual({ localIds: ['steer'], state: 'queued' });
            expect(stub.steerIndeterminateCalls).toEqual([]);
            expect(stub.session.queue.cancelByLocalId('steer')).toBe('consumed');
            expect(stub.emitMessagesConsumedCalls.filter(c => c.localIds.includes('steer'))).toHaveLength(1);
        } finally {
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            releasePrompt();
            stub.session.queue.close();
            await runPromise;
        }
    });

    it('does not correlate overlapping identical steers using native text alone', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        let releaseSnapshot!: (value: Array<{ id: string; text: string }>) => void;
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockImplementationOnce(() => new Promise(resolve => { releaseSnapshot = resolve; }))
            .mockResolvedValue([{ id: 'new-user', text: 'same correction' }]);
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('same correction', createMode(), 'steer-1');
            const first = steerHandlerOf(stub)({ localId: 'steer-1' });
            await vi.waitFor(() => expect(receipt).toHaveBeenCalledOnce());
            stub.session.queue.push('same correction', createMode(), 'steer-2');
            await steerHandlerOf(stub)({ localId: 'steer-2' });
            releaseSnapshot([]);
            await first;
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            releaseSoftSteer();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toHaveLength(2));
        } finally {
            releaseSnapshot?.([]);
            releaseSoftSteer();
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('does not mistake a delayed foreground input for an identical steer receipt', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages');
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        const foregroundText = harness.promptContents[0]
            .filter(part => part.type === 'text').map(part => part.text).join('');
        expect(foregroundText.length).toBeGreaterThan(0);
        receipt.mockResolvedValueOnce([]).mockResolvedValue([{ id: 'late-foreground', text: foregroundText }]);
        try {
            stub.session.queue.push(foregroundText, createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(receipt).not.toHaveBeenCalled();
            releaseSoftSteer();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['steer'], options: { steered: true } }
            ]));
        } finally {
            releaseSoftSteer();
            receipt.mockRestore();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('rejects a steer while idle with no active turn', async () => {
        const stub = createSessionStub([], { keepOpen: true });
        const runPromise = opencodeRemoteLauncher(stub.session as never);
        await vi.waitFor(() => expect(stub.rpcHandlers.has('steer-queued-message')).toBe(true));

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'No active steerable turn'
        });
        expect(harness.softSteerCalls).toEqual([]);
        // No reservation, no durable steer state: the row is left entirely to
        // the normal queue and delivered by an ordinary prompt.
        expect(harness.steerStateCalls).toEqual([]);
        await vi.waitFor(() => expect(harness.promptCount).toBe(1));
        expect(JSON.stringify(harness.promptContents[0])).toContain('mid-turn correction');

        stub.session.queue.close();
        await runPromise;
    });

    it('rejects a missing localId and a localId that is not queued', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        await expect(steerHandlerOf(stub)({})).resolves.toEqual({
            steered: false,
            error: 'Missing localId'
        });
        await expect(steerHandlerOf(stub)({ localId: 'never-queued' })).resolves.toEqual({
            steered: false,
            error: 'Message not in queue'
        });
        expect(harness.softSteerCalls).toEqual([]);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('rejects a duplicate steer for the same queued row', async () => {
        let releaseDispatch!: () => void;
        const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
        harness.deferSoftSteerDispatch = dispatchGate;
        const { stub, releasePrompt, runPromise } = await startTurn();
        const mode = createMode();

        stub.session.queue.push('mid-turn correction', mode, 'steer');
        const first = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.softSteerCalls).toHaveLength(1));

        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Message not in queue'
        });
        expect(harness.softSteerCalls).toHaveLength(1);

        releaseDispatch();
        await expect(first).resolves.toEqual({ steered: true });
        harness.deferSoftSteerDispatch = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it.each([
        ['isolated', createMode(), true],
        ['compact', createCompactMode(), false],
        ['clear', createClearMode(), false]
    ])('rejects an isolated %s item and restores its FIFO position', async (_label, mode, isolate) => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        if (isolate) {
            stub.session.queue.pushIsolated('control', mode, 'control');
        } else {
            stub.session.queue.push('control', mode, 'control');
        }
        await expect(steerHandlerOf(stub)({ localId: 'control' })).resolves.toEqual({
            steered: false,
            error: 'Control commands cannot be steered'
        });
        expect(harness.softSteerCalls).toEqual([]);
        expect(stub.session.queue.peekByLocalId('control')).not.toBeNull();

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it.each([
        ['permission', createPlanMode()],
        ['model', createMode('other-model')],
        ['effort', createModeWithEffort(undefined, 'high')]
    ])('rejects a queued message whose %s differs from the active turn', async (_label, mode) => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', mode, 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Queued message mode differs from the active turn'
        });
        expect(harness.softSteerCalls).toEqual([]);
        expect(stub.session.queue.peekByLocalId('steer')?.message).toBe('mid-turn correction');

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it.each(['model rejection', 'effort rejection', 'unsupported effort', 'coerced effort'] as const)(
        'steers with the resolved settings after %s',
        async (scenario) => {
            const modelFailure = scenario === 'model rejection';
            const requested = modelFailure ? createMode('ollama/b') : createModeWithEffort(undefined, 'high');
            const resolved = modelFailure ? createMode('ollama/a') : createModeWithEffort(undefined, 'low');
            harness.sessionModelsMetadata = { currentModelId: 'ollama/a', availableModels: [] };
            if (modelFailure) {
                harness.setModelImpl = async () => { throw new Error('Model unavailable'); };
            } else {
                harness.thoughtLevelOption = {
                    id: 'effort',
                    currentValue: scenario === 'coerced effort' ? 'high' : 'low',
                    options: scenario === 'effort rejection'
                        ? [{ value: 'low' }, { value: 'high' }]
                        : [{ value: 'low' }, { value: 'medium' }]
                };
                if (scenario === 'coerced effort') requested.modelReasoningEffort = 'max';
                if (scenario === 'effort rejection') {
                    harness.setConfigOptionImpl = async () => { throw new Error('Effort unavailable'); };
                }
            }
            const { stub, releasePrompt, runPromise } = await startTurn({ firstMode: requested });
            try {
                if (modelFailure) {
                    expect(stub.setModel).toHaveBeenCalledWith('ollama/a');
                } else {
                    expect(stub.setModelReasoningEffort).toHaveBeenCalledWith('low');
                }
                stub.session.queue.push('resolved correction', resolved, 'steer');
                await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
                await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual({
                    localIds: ['steer'], options: { steered: true }
                }));
                expect(harness.softSteerCalls).toEqual([{
                    sessionId: 'acp-session-1', content: [{ type: 'text', text: 'resolved correction' }]
                }]);
                expect(harness.promptCount).toBe(1);
                expect(stub.session.queue.cancelByLocalId('steer')).toBe('consumed');

                // The original request still differs from the running turn.
                const stale = modelFailure ? createMode('ollama/b') : createModeWithEffort(undefined, 'high');
                stub.session.queue.push('stale settings', stale, 'stale');
                await expect(steerHandlerOf(stub)({ localId: 'stale' })).resolves.toEqual({
                    steered: false,
                    error: 'Queued message mode differs from the active turn'
                });
                expect(harness.softSteerCalls).toHaveLength(1);
                expect(stub.session.queue.cancelByLocalId('stale')).toBe(true);
            } finally {
                harness.setModelImpl = null;
                harness.setConfigOptionImpl = null;
                harness.setModelArgs = [];
                harness.setConfigOptionArgs = [];
                await stopTurn(stub, releasePrompt, runPromise);
            }
        }
    );

    it.each([false, true])('preserves Default model intent after a successful reset with effort rejection=%s', async (rejectEffort) => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/default', availableModels: [] };
        harness.thoughtLevelOption = {
            id: 'effort', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }]
        };
        if (rejectEffort) {
            harness.setConfigOptionImpl = async () => { throw new Error('Effort unavailable'); };
        }
        let releasePrompt!: () => void;
        harness.promptImpl = async () => {
            if (harness.promptCount === 2) await new Promise<void>(resolve => { releasePrompt = resolve; });
        };
        const requested = rejectEffort ? { ...createResetMode(), modelReasoningEffort: 'high' } : createResetMode();
        const resolved = rejectEffort ? { ...createResetMode(), modelReasoningEffort: 'low' } : createResetMode();
        const stub = createSessionStub([
            { message: 'first', mode: createMode('ollama/custom'), localId: 'first' },
            { message: 'reset', mode: requested, localId: 'reset' }
        ], { keepOpen: true });
        const runPromise = opencodeRemoteLauncher(stub.session as never);
        try {
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(harness.setModelArgs).toEqual([
                { sessionId: 'acp-session-1', modelId: 'ollama/custom', flavor: 'opencode' },
                { sessionId: 'acp-session-1', modelId: 'ollama/default', flavor: 'opencode' }
            ]);
            if (rejectEffort) expect(stub.setModelReasoningEffort).toHaveBeenCalledWith('low');
            stub.session.queue.push('Default correction', resolved, 'steer');
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual({
                localIds: ['steer'], options: { steered: true }
            }));
            expect(harness.softSteerCalls).toEqual([{
                sessionId: 'acp-session-1', content: [{ type: 'text', text: 'Default correction' }]
            }]);
        } finally {
            harness.setConfigOptionImpl = null;
            harness.setModelArgs = [];
            harness.setConfigOptionArgs = [];
            harness.promptImpl = null;
            releasePrompt?.();
            stub.session.queue.close();
            await runPromise;
        }
    });

    it('rejects a normal steer while a compaction is in flight', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let releaseCompact!: () => void;
        compactHarness.triggerImpl = () => new Promise((resolve) => {
            releaseCompact = () => resolve({ ok: true });
        });
        const stub = createSessionStub(
            [
                { message: '', mode: createCompactMode('ollama/x'), localId: 'compact' },
                { message: 'mid-turn correction', mode: createCompactMode('ollama/x'), localId: 'steer' }
            ],
            { keepOpen: true }
        );
        const runPromise = opencodeRemoteLauncher(stub.session as never, {
            onCompactAvailabilityChange: () => {}
        });
        await vi.waitFor(() => expect(compactHarness.calls.length).toBe(1));

        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'No active steerable turn'
        });
        expect(harness.softSteerCalls).toEqual([]);

        releaseCompact();
        compactHarness.triggerImpl = null;
        stub.session.queue.close();
        await runPromise;
    });

    it('marks the steer indeterminate and sends nothing when the durable dispatching state fails', async () => {
        harness.steerStateResult = false;
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Steer state is indeterminate'
        });
        expect(harness.softSteerCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([['steer']]);
        // Held outside the automatic queue — never silently replayed.
        expect(stub.session.queue.peekByLocalId('steer')).toBeNull();

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('does not send into a finished turn, restores the row, and does not start the next prompt until bookkeeping finished', async () => {
        let releaseSteerState!: () => void;
        harness.deferSteerState = new Promise<void>((resolve) => { releaseSteerState = resolve; });
        let releasePrompt!: () => void;
        harness.promptImpl = () => new Promise<void>((resolve) => { releasePrompt = resolve; });
        const stub = createSessionStub(
            [
                { message: 'first', mode: createMode(), localId: 'first' },
                { message: 'second', mode: createMode(), localId: 'second' }
            ],
            { keepOpen: true }
        );
        const runPromise = opencodeRemoteLauncher(stub.session as never);
        await vi.waitFor(() => expect(harness.promptCount).toBe(1));

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        const steerPromise = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual(
            { localIds: ['steer'], state: 'dispatching' }
        ));

        // The foreground prompt finishes while persistence is still pending.
        harness.promptImpl = null;
        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        // No second prompt may start while the steer still owns the row.
        expect(harness.promptCount).toBe(1);

        releaseSteerState();
        await expect(steerPromise).resolves.toEqual({ steered: false, error: 'Active turn changed' });
        expect(harness.softSteerCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);

        // Restored in order and delivered by the next normal prompt — the row
        // was neither lost nor dropped on the floor.
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        expect(JSON.stringify(harness.promptContents[1])).toContain('mid-turn correction');
        stub.session.queue.close();
        harness.deferSteerState = null;
        await runPromise;
    });

    it('restores the original FIFO position and emits no consumed ack when ACP rejects the steer explicitly', async () => {
        harness.softSteerDispatchError = new Error('session/prompt rejected');
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('before', createMode(), 'before');
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        stub.session.queue.push('after', createMode(), 'after');

        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Failed to soft-steer into active turn'
        });
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);
        expect(harness.steerStateCalls).toEqual([
            { localIds: ['steer'], state: 'dispatching' },
            { localIds: ['steer'], state: 'queued' }
        ]);
        // Exact FIFO restoration: before, steer, after.
        expect(stub.session.queue.queue.map((item: { localId?: string }) => item.localId))
            .toEqual(['before', 'steer', 'after']);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('holds an ambiguous dispatch failure for explicit resolution instead of replaying it', async () => {
        harness.softSteerDispatchError = indeterminateError('ACP write callback failed');
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Steer outcome is being reconciled'
        });
        expect(stub.steerIndeterminateCalls).toEqual([['steer']]);
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        // No automatic replay, but an explicit cancel releases it.
        expect(stub.session.queue.peekByLocalId('steer')).toBeNull();
        expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('settles the soft-steer writer on a provider response while holding the row without a receipt', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        let rejectSteer!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((_, reject) => { rejectSteer = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            rejectSteer(Object.assign(new Error('provider failed after persisting input'), { code: -32603 }));
            await vi.waitFor(() => expect(stub.steerIndeterminateCalls).toEqual([['steer']]));
            expect(stub.session.queue.peekByLocalId('steer')).toBeNull();
            expect(harness.steerStateCalls).not.toContainEqual({ localIds: ['steer'], state: 'queued' });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            releasePrompt();
            await vi.waitFor(() => expect(stub.session.thinking).toBe(false));
            expect(harness.refreshSessionInfoCalls).toHaveLength(1);
        } finally {
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('never replays overlapping steers after an ordinary provider failure', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        let releaseSnapshot!: (value: Array<{ id: string; text: string }>) => void;
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages')
            .mockImplementationOnce(() => new Promise(resolve => { releaseSnapshot = resolve; }))
            .mockResolvedValue([{ id: 'native-new', text: 'correction' }]);
        let rejectSteer!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((_, reject) => { rejectSteer = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let first: Promise<unknown> | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer-1');
            first = steerHandlerOf(stub)({ localId: 'steer-1' });
            await vi.waitFor(() => expect(receipt).toHaveBeenCalledOnce());
            stub.session.queue.push('correction', createMode(), 'steer-2');
            await steerHandlerOf(stub)({ localId: 'steer-2' });
            releaseSnapshot([]); await first;
            rejectSteer(new Error('provider failed after dispatch'));
            await vi.waitFor(() => expect(stub.steerIndeterminateCalls.flat().sort()).toEqual(['steer-1', 'steer-2']));
            expect(harness.steerStateCalls.filter(call => call.state === 'queued')).toEqual([]);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
        } finally {
            releaseSnapshot?.([]); await first?.catch(() => {});
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('keeps undispatched persistence gated after plain Stop before a newer message', async () => {
        let releaseState!: () => void;
        harness.deferSteerState = new Promise<void>(resolve => { releaseState = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        stub.session.queue.push('older correction', createMode(), 'steer');
        const steering = steerHandlerOf(stub)({ localId: 'steer' });
        try {
            await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual({ localIds: ['steer'], state: 'dispatching' }));
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            stub.session.queue.push('newer input', createMode(), 'newer');
            releasePrompt();
            await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(harness.promptCount).toBe(1);
            expect(stub.sessionEvents.filter(event => event.type === 'ready')).toEqual([]);
            releaseState(); await steering;
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            expect(harness.promptContents[1]).toEqual([{ type: 'text', text: 'older correction\nnewer input' }]);
            expect(harness.softSteerCalls).toEqual([]);
        } finally {
            releaseState(); await steering.catch(() => {});
            harness.deferSteerState = null; releasePrompt(); stub.session.queue.close(); await runPromise;
        }
    });

    it('holds an ambiguous completion failure and never replays it', async () => {
        let rejectSoftSteer!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((_, reject) => { rejectSoftSteer = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
        rejectSoftSteer(indeterminateError('ACP transport closed'));

        // Delivery stays unproven and user-resolvable: held out of the queue,
        // no consumed ack, and only an explicit cancel releases it.
        await vi.waitFor(() => expect(stub.steerIndeterminateCalls).toEqual([['steer']]));
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.session.queue.peekByLocalId('steer')).toBeNull();
        expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);

        // That delivery ambiguity is independent of the backend's logical
        // request lifetime: `completed` settled, so the ACP counters are
        // already down and an ordinary Stop must not force-settle them again
        // (which would deactivate the foreground handler for nothing).
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');
        expect(harness.abortSoftSteersCalls).toBe(0);

        harness.deferSoftSteer = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('acknowledges dispatch before completion but does not start the next prompt until completion', async () => {
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>((resolve) => { releaseSoftSteer = resolve; });
        const { stub, handlers, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        stub.session.queue.push('second', createMode(), 'second');

        // The RPC returns as soon as stdin accepted the inject.
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
        // Foreground turn still in flight: no ready, no next prompt.
        expect(stub.sessionEvents.filter((event) => event.type === 'ready')).toEqual([]);
        expect(harness.promptCount).toBe(1);

        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        // Completion still gates the next prompt.
        expect(harness.promptCount).toBe(1);
        expect(stub.sessionEvents.filter((event) => event.type === 'ready')).toEqual([]);

        releaseSoftSteer();
        await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual(
            { localIds: ['steer'], options: { steered: true } }
        ));
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        void handlers;

        harness.deferSoftSteer = null;
        stub.session.queue.close();
        await runPromise;
    });

    it('prevents sending into a new backend when an abort lands during persistence', async () => {
        let releaseSteerState!: () => void;
        harness.deferSteerState = new Promise<void>((resolve) => { releaseSteerState = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        const steerPromise = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual(
            { localIds: ['steer'], state: 'dispatching' }
        ));

        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        releaseSteerState();

        await expect(steerPromise).resolves.toEqual({ steered: false, error: 'Active turn changed' });
        expect(harness.softSteerCalls).toEqual([]);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('restores the row when the ACP call fails synchronously, before anything was sent', async () => {
        harness.softSteerThrow = new Error('no active ACP prompt to soft-steer into');
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('before', createMode(), 'before');
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        stub.session.queue.push('after', createMode(), 'after');

        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Failed to soft-steer into active turn'
        });
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);
        expect(stub.session.queue.queue.map((item: { localId?: string }) => item.localId))
            .toEqual(['before', 'steer', 'after']);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('prevents sending into a new backend when a switch lands during persistence', async () => {
        let releaseSteerState!: () => void;
        harness.deferSteerState = new Promise<void>((resolve) => { releaseSteerState = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        const steerPromise = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual(
            { localIds: ['steer'], state: 'dispatching' }
        ));

        const switchPromise = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
        releaseSteerState();
        await switchPromise;

        await expect(steerPromise).resolves.toEqual({ steered: false, error: 'Active turn changed' });
        expect(harness.softSteerCalls).toEqual([]);

        harness.deferSteerState = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('advertises steerability only while a normal prompt runs, and drops it on abort and teardown', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        // Live prompt: the web's queued Steer button is reachable, and it was
        // published as false before the first prompt ran.
        await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(true));
        expect(stub.steeringActiveCalls[0]).toBe(false);

        releasePrompt();
        await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(false));

        // Abort keeps it false, and the terminal teardown leaves it false too.
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        expect(stub.steeringActiveCalls.at(-1)).toBe(false);
        stub.session.queue.close();
        await runPromise;
        expect(stub.steeringActiveCalls.at(-1)).toBe(false);
    });

    it('does not advertise steerability during a compaction', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let releaseCompact!: () => void;
        compactHarness.triggerImpl = () => new Promise((resolve) => {
            releaseCompact = () => resolve({ ok: true });
        });
        const stub = createSessionStub(
            [{ message: '', mode: createCompactMode('ollama/x'), localId: 'compact' }],
            { keepOpen: true }
        );
        const runPromise = opencodeRemoteLauncher(stub.session as never, {
            onCompactAvailabilityChange: () => {}
        });
        await vi.waitFor(() => expect(compactHarness.calls.length).toBe(1));
        expect(stub.steeringActiveCalls).not.toContain(true);

        releaseCompact();
        compactHarness.triggerImpl = null;
        stub.session.queue.close();
        await runPromise;
    });

    it('lets a new normal turn finish ready even when an aborted steer never completes', async () => {
        // The concurrent ACP request was cancelled by the abort and will never
        // answer; its completion callback stays attached so an accepted steer
        // can still be acknowledged later.
        harness.deferSoftSteer = new Promise<void>(() => {});
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });

        releasePrompt();
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        // Abort resets the queue, so the next normal turn is queued afterwards.
        stub.session.queue.push('second', createMode(), 'second');

        // The new normal turn must reach ready instead of blocking forever on
        // the old steer's unresolved completion.
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        await vi.waitFor(() => expect(stub.sessionEvents).toContainEqual({ type: 'ready' }));
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steeringActiveCalls.at(-1)).toBe(false);
        expect(stub.steerIndeterminateCalls).toEqual([['steer']]);
        expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);

        harness.deferSoftSteer = null;
        harness.promptImpl = null;
        stub.session.queue.close();
        await runPromise;
    });

    it('does not consume a replacement after an abandoned steer completes late', async () => {
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push('old correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            // Explicit Retry releases the old unknown reservation and queues
            // a replacement with the same localId.
            expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);
            stub.session.queue.push('replacement', createMode(), 'steer');
            releaseSoftSteer();
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(stub.session.queue.peekByLocalId('steer')?.message).toBe('replacement');
        } finally {
            releaseSoftSteer();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['resolve', 'reject'] as const)('keeps a fresh attempt owned when an abandoned explicit steer retry reports %s', async outcome => {
        let resolveOld!: () => void;
        let rejectOld!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseSecond: (() => void) | undefined;
        let resolveNew: (() => void) | undefined;
        try {
            stub.session.queue.push('correction', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            releasePrompt();
            harness.promptImpl = () => new Promise<void>(resolve => { releaseSecond = resolve; });
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveNew = resolve; });
            await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
            if (outcome === 'resolve') resolveOld();
            else rejectOld(new Error('old attempt failed late'));
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(stub.steerIndeterminateCalls).toEqual([['steer']]);
            expect(stub.session.queue.cancelByLocalId('steer')).toBe('in-flight');
            resolveNew!();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['steer'], options: { steered: true } }
            ]));
        } finally {
            resolveOld(); resolveNew?.(); releaseSecond?.();
            harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['foreground', 'steer', 'failed-steer', 'failed-foreground'] as const)('post-stop native receipts recover only after successful old %s responses', async writer => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        let resolveOld!: () => void;
        let rejectOld!: (error: Error) => void;
        harness.deferSoftSteer = new Promise<void>((resolve, reject) => { resolveOld = resolve; rejectOld = reject; });
        const { stub, releasePrompt, rejectPrompt, runPromise } = await startTurn();
        let releaseSecond: (() => void) | undefined;
        let resolveNew: (() => void) | undefined;
        try {
            const text = 'same correction';
            if (writer === 'steer' || writer === 'failed-steer') {
                stub.session.queue.push(text, createMode(), 'old-steer');
                await steerHandlerOf(stub)({ localId: 'old-steer' });
            }
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            if (writer === 'failed-foreground') rejectPrompt(indeterminateError('old foreground response lost'));
            else releasePrompt();
            if (writer === 'failed-steer') rejectOld(indeterminateError('old native response lost'));
            else resolveOld();
            await vi.waitFor(() => expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1));
            await vi.waitFor(() => expect(stub.session.thinking).toBe(false));
            await new Promise<void>(resolve => setImmediate(resolve));
            stub.emitMessagesConsumedCalls.length = 0;
            harness.promptImpl = () => new Promise<void>(resolve => { releaseSecond = resolve; });
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            const oldMessage = { id: 'already-saved-old-input', text: 'earlier correction' };
            receipt.mockReset().mockResolvedValueOnce([oldMessage]).mockResolvedValue([
                oldMessage, { id: 'new-native-input', text }
            ]);
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveNew = resolve; });
            stub.session.queue.push(text, createMode(), 'new-steer');
            await steerHandlerOf(stub)({ localId: 'new-steer' });
            if (writer === 'failed-steer' || writer === 'failed-foreground') {
                expect(receipt).not.toHaveBeenCalled();
                expect(stub.emitMessagesConsumedCalls).toEqual([]);
                resolveNew!();
            }
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['new-steer'], options: { steered: true } }
            ]));
            // The foreground and new soft prompt are still unresolved in the
            // recovery cases: this is input acceptance, not output completion.
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1);
        } finally {
            resolveOld(); resolveNew?.(); releaseSecond?.();
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['synthetic', 'compaction'])('does not mistake a native %s helper for a pending user input', async kind => {
        const text = 'Summarize the task tool output above and continue with your task.';
        const helper = { info: { id: 'internal-native-row', role: 'user' }, parts: kind === 'synthetic'
            ? [{ type: 'text', text, synthetic: true }]
            : [{ type: 'compaction', auto: true }, { type: 'text', text }] };
        let calls = 0;
        let actualInputSaved = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(
            calls++ === 0 ? [] : actualInputSaved
                ? [helper, { info: { id: 'real-native-input', role: 'user' }, parts: [{ type: 'text', text }] }]
                : [helper]
        ));
        let resolveSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push(text, createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(calls).toBeGreaterThanOrEqual(2);
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            actualInputSaved = true;
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['steer'], options: { steered: true } }
            ]));
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(0);
        } finally {
            resolveSteer(); nativeFetch.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('does not mistake an unmarked native compaction replay for a repeated pending input', async () => {
        const text = 'previous correction';
        const original = { info: { id: 'earlier-input', role: 'user' }, parts: [{ type: 'text', text }] };
        const replay = { info: { id: 'native-overflow-replay', role: 'user' }, parts: [{ type: 'text', text }] };
        let calls = 0;
        let actualInputSaved = false;
        const nativeFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(
            calls++ === 0 ? [original] : [original, replay, ...(actualInputSaved
                ? [{ info: { id: 'genuine-repeated-input', role: 'user' }, parts: [{ type: 'text', text }] }]
                : [])]
        ));
        let resolveSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        try {
            stub.session.queue.push(text, createMode(), 'repeated-steer');
            await steerHandlerOf(stub)({ localId: 'repeated-steer' });
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            actualInputSaved = true;
            await new Promise(resolve => setTimeout(resolve, 150));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            resolveSteer();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['repeated-steer'], options: { steered: true } }
            ]));
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(0);
        } finally {
            resolveSteer(); nativeFetch.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('waits for its own response while a native slash foreground may save expanded text', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValueOnce([])
            .mockResolvedValue([{ id: 'expanded-foreground', text: 'expanded command body' }]);
        let resolveSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseCommand: (() => void) | undefined;
        try {
            releasePrompt();
            await vi.waitFor(() => expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1));
            harness.promptImpl = () => new Promise<void>(resolve => { releaseCommand = resolve; });
            stub.session.queue.push('/native-command arguments', createMode(), 'command');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            stub.session.queue.push('expanded command body', createMode(), 'steer');
            await steerHandlerOf(stub)({ localId: 'steer' });
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            resolveSteer();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['steer'], options: { steered: true } }
            ]));
        } finally {
            resolveSteer(); releaseCommand?.(); receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('post-stop keeps receipt recovery when a successful foreground is still refreshing its transcript', async () => {
        const transcript = await import('./utils/opencodeNativeTranscript');
        let releaseRefresh!: () => void;
        const heldRefresh = new Promise<void>(resolve => { releaseRefresh = resolve; });
        let refreshCalls = 0;
        const refresh = vi.spyOn(transcript.OpencodeNativeTranscript.prototype, 'refresh').mockImplementation(() => {
            refreshCalls++;
            return refreshCalls === 2 ? heldRefresh : Promise.resolve();
        });
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValueOnce([]).mockResolvedValue([
            { id: 'new-native-input', text: 'correction' }
        ]);
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseSecond: (() => void) | undefined;
        let resolveSteer: (() => void) | undefined;
        try {
            releasePrompt();
            await vi.waitFor(() => expect(refreshCalls).toBe(2));
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1);
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            releaseRefresh();
            harness.promptImpl = () => new Promise<void>(resolve => { releaseSecond = resolve; });
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveSteer = resolve; });
            stub.session.queue.push('correction', createMode(), 'new-steer');
            await steerHandlerOf(stub)({ localId: 'new-steer' });
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['new-steer'], options: { steered: true } }
            ]));
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1);
        } finally {
            releaseRefresh(); resolveSteer?.(); releaseSecond?.();
            refresh.mockRestore(); receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('post-stop resumes receipts when an old writer succeeds while a newer foreground remains live', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        let resolveOld!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveOld = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseSecond: (() => void) | undefined;
        let resolveNew: (() => void) | undefined;
        try {
            stub.session.queue.push('same correction', createMode(), 'old-steer');
            await steerHandlerOf(stub)({ localId: 'old-steer' });
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            releasePrompt();
            harness.promptImpl = () => new Promise<void>(resolve => { releaseSecond = resolve; });
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            resolveOld();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['old-steer'], options: { steered: true } }
            ]));
            stub.emitMessagesConsumedCalls.length = 0;
            const oldMessage = { id: 'old-native-input', text: 'same correction' };
            receipt.mockReset().mockResolvedValueOnce([oldMessage]).mockResolvedValue([
                oldMessage, { id: 'new-native-input', text: 'new correction' }
            ]);
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveNew = resolve; });
            stub.session.queue.push('new correction', createMode(), 'new-steer');
            await steerHandlerOf(stub)({ localId: 'new-steer' });
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['new-steer'], options: { steered: true } }
            ]));
            expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(1);
        } finally {
            resolveOld(); resolveNew?.(); releaseSecond?.();
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('post-stop does not use a late old write after the next foreground completed and drained', async () => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        let resolveOld!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveOld = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();
        let releaseThird: (() => void) | undefined;
        let resolveNew: (() => void) | undefined;
        try {
            stub.session.queue.push('same correction', createMode(), 'old-steer');
            await steerHandlerOf(stub)({ localId: 'old-steer' });
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            releasePrompt();
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            await vi.waitFor(() => expect(harness.events.filter(event => event === 'prompt:end')).toHaveLength(2));
            await vi.waitFor(() => expect(stub.session.thinking).toBe(false));
            harness.promptImpl = () => new Promise<void>(resolve => { releaseThird = resolve; });
            stub.session.queue.push('third foreground', createMode(), 'third');
            await vi.waitFor(() => expect(harness.promptCount).toBe(3));
            receipt.mockReset().mockResolvedValueOnce([]).mockResolvedValue([
                { id: 'late-old-input-only', text: 'same correction' }
            ]);
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveNew = resolve; });
            stub.session.queue.push('same correction', createMode(), 'new-steer');
            await steerHandlerOf(stub)({ localId: 'new-steer' });
            await new Promise<void>(resolve => setImmediate(resolve));
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(receipt).not.toHaveBeenCalled();
            resolveNew!();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['new-steer'], options: { steered: true } }
            ]));
        } finally {
            resolveOld(); resolveNew?.(); releaseThird?.();
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it.each(['foreground', 'steer'] as const)('does not treat an abandoned %s late native save as a newer steer receipt', async writer => {
        const receipts = await import('./utils/opencodeInputReceipt');
        const receipt = vi.spyOn(receipts, 'fetchOpencodeUserMessages').mockResolvedValue(null);
        let resolveOld!: () => void;
        harness.deferSoftSteer = new Promise<void>(resolve => { resolveOld = resolve; });
        const { stub, releasePrompt, rejectPrompt, runPromise } = await startTurn();
        let releaseSecond: (() => void) | undefined;
        let resolveNew: (() => void) | undefined;
        try {
            const text = writer === 'foreground'
                ? harness.promptContents[0].filter(part => part.type === 'text').map(part => part.text).join('')
                : 'same correction';
            if (writer === 'steer') {
                stub.session.queue.push(text, createMode(), 'old-steer');
                await steerHandlerOf(stub)({ localId: 'old-steer' });
            }
            await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
            // A successful native response fences that request's input writes.
            // To model an abandoned foreground still capable of a late save,
            // its transport result must remain unknown, not report success.
            if (writer === 'foreground') rejectPrompt(indeterminateError('foreground response lost'));
            else releasePrompt();
            harness.promptImpl = () => new Promise<void>(resolve => { releaseSecond = resolve; });
            stub.session.queue.push('second foreground', createMode(), 'second');
            await vi.waitFor(() => expect(harness.promptCount).toBe(2));
            receipt.mockReset().mockResolvedValueOnce([]).mockResolvedValue([{ id: 'old-attempt-native-id', text }]);
            harness.deferSoftSteer = new Promise<void>(resolve => { resolveNew = resolve; });
            stub.session.queue.push(text, createMode(), 'new-steer');
            await steerHandlerOf(stub)({ localId: 'new-steer' });
            expect(stub.emitMessagesConsumedCalls).toEqual([]);
            expect(receipt).not.toHaveBeenCalled();
            resolveNew!();
            await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toEqual([
                { localIds: ['new-steer'], options: { steered: true } }
            ]));
        } finally {
            resolveOld(); resolveNew?.(); releaseSecond?.();
            receipt.mockRestore(); harness.deferSoftSteer = null;
            await stopTurn(stub, releasePrompt, runPromise);
        }
    });

    it('keeps the next prompt gated until a definite dispatch rejection is fully restored', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        stub.session.queue.push('second', createMode(), 'second');
        const { steering, releaseState } = await startRejectedDispatchRestore(stub);
        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        expect(harness.promptCount).toBe(1);
        expect(stub.sessionEvents.filter(event => event.type === 'ready')).toEqual([]);
        releaseState(); await steering;
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        expect(JSON.stringify(harness.promptContents[1])).toContain('mid-turn correction');
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);
        harness.deferSteerState = null; harness.deferSoftSteerDispatch = null; harness.deferSoftSteer = null;
        stub.session.queue.close(); await runPromise;
    });


    it('refuses a new steer once a stalled runtime has been cancelled from stderr', async () => {
        let releasePrompt!: () => void;
        harness.promptImpl = () => new Promise<void>((resolve) => {
            releasePrompt = resolve;
        });
        const stub = createSessionStub(
            [{ message: 'first', mode: createMode(), localId: 'first' }],
            { keepOpen: true }
        );
        const runPromise = opencodeRemoteLauncher(stub.session as never);
        await vi.waitFor(() => expect(harness.promptCount).toBe(1));
        await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(true));

        // A dispatched steer whose concurrent prompt the runtime cancelled and
        // will never answer.
        harness.deferSoftSteer = new Promise<void>(() => {});
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });

        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'API quota exceeded. Retrying in 30 seconds',
            raw: 'quota exceeded'
        });
        await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1'));

        // The cancelled runtime accepts no further mid-turn steer, and the
        // killed steer's bookkeeping no longer gates the next turn.
        expect(stub.steeringActiveCalls.at(-1)).toBe(false);
        stub.session.queue.push('second', createMode(), 'second');
        await expect(steerHandlerOf(stub)({ localId: 'second' })).resolves.toEqual({
            steered: false,
            error: 'No active steerable turn'
        });
        expect(harness.softSteerCalls).toHaveLength(1);

        harness.deferSoftSteer = null;
        releasePrompt();
        harness.promptImpl = null;
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        stub.session.queue.close();
        await runPromise;
    });

    it('completes a definite pre-dispatch restore before a switch finishes cleanup', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        const { steering, releaseState } = await startRejectedDispatchRestore(stub);
        releasePrompt();
        const switching = (stub.rpcHandlers.get('switch') as () => Promise<void>)();
        await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(false));
        expect(harness.promptCount).toBe(1);
        releaseState(); await steering; await switching;
        await vi.waitFor(() => expect(harness.cleanupEvents).toContain('cleanup:disconnect'));
        expect(harness.softSteerCalls).toHaveLength(1);
        expect(harness.abortSoftSteersCalls).toBe(0);
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);
        harness.deferSteerState = null; harness.deferSoftSteerDispatch = null; harness.deferSoftSteer = null;
        stub.session.queue.close(); await runPromise;
    });


    it('force-settles a killed soft steer so the next turn\'s model update is not blocked', async () => {
        harness.sessionModelsMetadata = { currentModelId: 'ollama/first', availableModels: [] };
        // The steer was accepted on dispatch but the runtime never answers its
        // concurrent prompt: the stall cancel kills that ACP request.
        harness.deferSoftSteer = new Promise<void>(() => {});
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });

        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'API quota exceeded. Retrying in 30 seconds',
            raw: 'quota exceeded'
        });
        await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1'));
        // The killed steer's backend counters are reset, so the
        // response-complete wait behind the next turn's model/effort update is
        // not held open by a request that will never answer.
        await vi.waitFor(() => expect(harness.abortSoftSteersCalls).toBe(1));

        releasePrompt();
        harness.promptImpl = null;
        // Next normal turn switches model (which waits for response-complete
        // in the real backend) and must still run and reach ready.
        stub.session.queue.push('second', createMode('ollama/second'), 'second');
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        expect(harness.setModelArgs).toContainEqual({ sessionId: 'acp-session-1', modelId: 'ollama/second', flavor: 'opencode' });
        await vi.waitFor(() => expect(stub.sessionEvents).toContainEqual({ type: 'ready' }));
        expect(harness.softSteerCalls).toHaveLength(1);

        harness.deferSoftSteer = null;
        stub.session.queue.close();
        await runPromise;
    });

    it('does not touch ACP soft-steer bookkeeping on an ordinary abort with no steer', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        // No soft request was ever dispatched by this session, so cancelling
        // must leave the foreground handler alone — otherwise the cancelled
        // tool's final tool_result and the trailing text would be dropped.
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        expect(harness.abortSoftSteersCalls).toBe(0);
        expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('does not touch ACP soft-steer bookkeeping on an ordinary stall cancel with no steer', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'API quota exceeded. Retrying in 30 seconds',
            raw: 'quota exceeded'
        });
        await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1'));
        expect(harness.abortSoftSteersCalls).toBe(0);

        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('rejects a steer once the foreground ACP request answered but prompt() is still draining', async () => {
        const { stub, releasePrompt, runPromise } = await startTurn();

        // ACP has answered session/prompt; only the update drain remains, so
        // the turn is over from the agent's point of view.
        harness.promptRequestInFlight = false;
        stub.session.queue.push('mid-turn correction', createMode(), 'steer');

        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'No active steerable turn'
        });
        // No reservation was even taken: the row is untouched for its turn.
        expect(harness.steerStateCalls).toEqual([]);
        expect(harness.softSteerCalls).toEqual([]);
        expect(stub.session.queue.peekByLocalId('steer')).not.toBeNull();

        harness.promptRequestInFlight = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('restores the row when the foreground request answers during dispatching persistence', async () => {
        let releaseSteerState!: () => void;
        harness.deferSteerState = new Promise<void>((resolve) => { releaseSteerState = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        const steerPromise = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual(
            { localIds: ['steer'], state: 'dispatching' }
        ));

        // The ACP request answers while the durable write is still pending.
        harness.promptRequestInFlight = false;
        releaseSteerState();

        await expect(steerPromise).resolves.toEqual({ steered: false, error: 'Active turn changed' });
        expect(harness.softSteerCalls).toEqual([]);
        expect(harness.steerStateCalls).toEqual([
            { localIds: ['steer'], state: 'dispatching' },
            { localIds: ['steer'], state: 'queued' }
        ]);
        expect(stub.session.queue.peekByLocalId('steer')).not.toBeNull();

        harness.promptRequestInFlight = null;
        harness.deferSteerState = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('stops advertising steerability before draining a deferred steer completion', async () => {
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>((resolve) => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });
        await vi.waitFor(() => expect(stub.steeringActiveCalls.at(-1)).toBe(true));

        // The foreground turn returns while the steer is still pending: the
        // drain waits, and the advertisement must already be false so no
        // queued row offers a steer that would be rejected.
        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        expect(stub.steeringActiveCalls.at(-1)).toBe(false);
        expect(harness.promptCount).toBe(1);

        releaseSoftSteer();
        await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual(
            { localIds: ['steer'], options: { steered: true } }
        ));

        harness.deferSoftSteer = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('keeps an unsent steer gating the queue after a stall cancel, and restores it in FIFO order', async () => {
        let releaseSteerState!: () => void;
        harness.deferSteerState = new Promise<void>((resolve) => { releaseSteerState = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('steer row', createMode(), 'steer');
        stub.session.queue.push('newer row', createMode(), 'newer');
        const steerPromise = steerHandlerOf(stub)({ localId: 'steer' });
        await vi.waitFor(() => expect(harness.steerStateCalls).toContainEqual(
            { localIds: ['steer'], state: 'dispatching' }
        ));

        // Stall cancels the runtime while the steer is still only in
        // persistence — nothing was transmitted yet.
        harness.stderrHandler!({
            type: 'quota_exceeded',
            message: 'API quota exceeded. Retrying in 30 seconds',
            raw: 'quota exceeded'
        });
        await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1'));
        expect(harness.abortSoftSteersCalls).toBe(0);

        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        // The held row still gates the turn: no ready, and the newer queued
        // message must not overtake it.
        expect(harness.promptCount).toBe(1);
        expect(stub.sessionEvents.filter((event) => event.type === 'ready')).toEqual([]);

        releaseSteerState();
        await expect(steerPromise).resolves.toEqual({ steered: false, error: 'Active turn changed' });
        expect(harness.softSteerCalls).toEqual([]);

        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        // Restored at its original FIFO position: ahead of the newer row.
        expect(harness.promptContents[1]).toEqual([{ type: 'text', text: 'steer row\nnewer row' }]);
        expect(stub.emitMessagesConsumedCalls).toEqual([]);

        harness.deferSteerState = null;
        stub.session.queue.close();
        await runPromise;
    });

    it.each(['stall', 'plain Stop'])('keeps a settled pre-dispatch restoration gated after %s', async reason => {
        const { stub, releasePrompt, runPromise } = await startTurn();
        stub.session.queue.push('steer row', createMode(), 'steer');
        const { steering, releaseState } = await startRejectedDispatchRestore(stub);
        if (reason === 'stall') {
            harness.stderrHandler!({ type: 'quota_exceeded', message: 'API quota exceeded. Retrying in 30 seconds', raw: 'quota exceeded' });
            await vi.waitFor(() => expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1'));
        } else await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        stub.session.queue.push('newer row', createMode(), 'newer');
        releasePrompt();
        await vi.waitFor(() => expect(harness.events).toContain('prompt:end'));
        expect(harness.abortSoftSteersCalls).toBe(0);
        expect(harness.promptCount).toBe(1);
        expect(stub.sessionEvents.filter(event => event.type === 'ready')).toEqual([]);
        releaseState(); await steering;
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        expect(harness.promptContents[1]).toEqual([{ type: 'text', text: 'steer row\nnewer row' }]);
        expect(stub.emitMessagesConsumedCalls).toEqual([]);
        expect(stub.steerIndeterminateCalls).toEqual([]);
        harness.deferSteerState = null; harness.deferSoftSteerDispatch = null; harness.deferSoftSteer = null;
        stub.session.queue.close(); await runPromise;
    });


    it('keeps a newer turn\'s soft-steer ownership when an older settled request reports late', async () => {
        let settleFirst!: () => void;
        const firstCompletion = new Promise<void>((resolve) => { settleFirst = resolve; });
        harness.deferSoftSteer = firstCompletion;
        const { stub, releasePrompt, runPromise } = await startTurn();

        // Turn 1: a steer whose request this turn's Stop force-settles.
        stub.session.queue.push('first steer', createMode(), 'steer-1');
        await expect(steerHandlerOf(stub)({ localId: 'steer-1' })).resolves.toEqual({ steered: true });
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        expect(harness.abortSoftSteersCalls).toBe(1);
        releasePrompt();

        // Turn 2 runs and dispatches its own still-unanswered soft request.
        let releaseSecond!: () => void;
        harness.promptImpl = () => new Promise<void>((resolve) => { releaseSecond = resolve; });
        stub.session.queue.push('second turn', createMode(), 'turn-2');
        await vi.waitFor(() => expect(harness.promptCount).toBe(2));
        harness.deferSoftSteer = new Promise<void>(() => {});
        stub.session.queue.push('second steer', createMode(), 'steer-2');
        await expect(steerHandlerOf(stub)({ localId: 'steer-2' })).resolves.toEqual({ steered: true });
        expect(harness.softSteerCalls).toHaveLength(2);

        // Turn 1's request finally answers, long after its own ownership was
        // settled. It may only clear its own record and flag.
        harness.deferSoftSteer = null;
        settleFirst();
        await new Promise<void>((resolve) => setImmediate(resolve));

        // Turn 2's ownership survived that late report, so its Stop still
        // recognises the outstanding request and recovers the counters.
        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        expect(harness.abortSoftSteersCalls).toBe(2);

        harness.promptImpl = null;
        releaseSecond();
        stub.session.queue.close();
        await runPromise;
    });

    it('acknowledges an abandoned steer exactly once when completion later proves acceptance', async () => {
        let releaseSoftSteer!: () => void;
        harness.deferSoftSteer = new Promise<void>((resolve) => { releaseSoftSteer = resolve; });
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({ steered: true });

        await (stub.rpcHandlers.get('abort') as () => Promise<void>)();
        // The still-pending steer's ACP bookkeeping is force-settled so it
        // cannot hold the next turn's message handler.
        expect(harness.abortSoftSteersCalls).toBe(1);
        releaseSoftSteer();

        await vi.waitFor(() => expect(stub.emitMessagesConsumedCalls).toContainEqual(
            { localIds: ['steer'], options: { steered: true } }
        ));
        expect(stub.emitMessagesConsumedCalls.filter((call) => call.localIds.includes('steer'))).toHaveLength(1);
        // Stop first exposes the unknown outcome for explicit resolution;
        // late completion can still consume it if the user left it alone.
        expect(stub.steerIndeterminateCalls).toEqual([['steer']]);

        harness.deferSoftSteer = null;
        await stopTurn(stub, releasePrompt, runPromise);
    });

    it('does not resurrect a steer row the user explicitly cancelled after a restore', async () => {
        harness.softSteerDispatchError = new Error('session/prompt rejected');
        const { stub, releasePrompt, runPromise } = await startTurn();

        stub.session.queue.push('mid-turn correction', createMode(), 'steer');
        await expect(steerHandlerOf(stub)({ localId: 'steer' })).resolves.toEqual({
            steered: false,
            error: 'Failed to soft-steer into active turn'
        });
        expect(stub.session.queue.peekByLocalId('steer')).not.toBeNull();

        // Explicit cancel of the restored row: it must not come back, and the
        // next prompt must not be given the abandoned input.
        expect(stub.session.queue.cancelByLocalId('steer')).toBe(true);
        expect(stub.session.queue.peekByLocalId('steer')).toBeNull();
        expect(stub.emitMessagesConsumedCalls).toEqual([]);

        await stopTurn(stub, releasePrompt, runPromise);
        expect(harness.promptContents.every((content) => JSON.stringify(content).includes('mid-turn correction') === false))
            .toBe(true);
    });
});

function backendHarnessCreateArgs(): Record<string, unknown> {
    return harness.createBackendArgs[0] ?? {};
}

function backendCreateArgsIncludePortFlags(): boolean {
    const args = harness.createBackendArgs[0] as { port?: number; hostname?: string } | undefined;
    return args?.port !== undefined || args?.hostname !== undefined;
}

describe('opencodeRemoteLauncher v2 flavor wiring', () => {
    it('collects a v2 round through the discovered authenticated API before ready', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        const { session, sentAgentMessages, sessionEvents, deliveryEvents } = createSessionStub([{ message: 'v2 round', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(roundSummaryHarness.snapshotCalls).toEqual([expect.objectContaining({
            baseUrl: 'http://127.0.0.1:41234', api: { version: 'v2', password: 'fixture-password' }
        })]);
        expect(roundSummaryHarness.summaryCalls).toEqual([expect.objectContaining({
            baseUrl: 'http://127.0.0.1:41234', api: { version: 'v2', password: 'fixture-password' }
        })]);
        expect(sentAgentMessages).toEqual([expect.objectContaining({ type: 'round-summary' })]);
        expect(sessionEvents).toEqual([{ type: 'ready' }]);
        expect(deliveryEvents).toEqual(['agent', 'ready']);
    });

    it('preserves the v2 prompt and ready when API discovery fails', async () => {
        harness.detectedVersion = 'v2';
        const { session, sentAgentMessages, sessionEvents } = createSessionStub([{ message: 'v2 without discovery', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        expect(JSON.stringify(harness.promptContents)).toContain('v2 without discovery');
        expect(roundSummaryHarness.snapshotCalls).toEqual([]);
        expect(roundSummaryHarness.summaryCalls).toEqual([]);
        expect(sentAgentMessages).toEqual([]);
        expect(sessionEvents).toContainEqual({ type: 'ready' });
    });


    beforeEach(() => {
        harness.eventStreamOptions = [];

    });

    afterEach(async () => {
        harness.detectedVersion = null;
        harness.loopbackListeners = [];
        harness.discoveredPort = null;
        harness.discoveredPassword = null;
        harness.backendPid = 4242;
        harness.createBackendArgs = [];
        harness.v2DiscoveryCalls = [];
        harness.v2PasswordCalls = [];
        harness.servePid = null;
        harness.servePidCalls = [];
        harness.events = [];
        harness.eventStreamOptions = [];
        harness.eventStreamCloseCount = 0;
        harness.sessionModelsMetadata = undefined;
        harness.promptCount = 0;
        harness.promptImpl = null;
        harness.newSessionImpl = null;
        compactHarness.calls = [];
        compactHarness.v2Calls = [];
        compactHarness.v2VerifyCalls = [];
        compactHarness.v2VerifyResult = { status: 'success', text: 'v2 summary text' };
        compactHarness.operationEvents = [];
        compactHarness.result = { ok: true };
        compactHarness.markerSnapshot = { markerIds: ['before-this-request'] };
        const backendModule = await import('./utils/opencodeBackend');
        const backendModuleFns = backendModule as unknown as Record<string, ReturnType<typeof vi.fn>>;
        for (const name of ['createOpencodeBackend', 'detectOpencodeFlavorVersion', 'discoverOpencodeV2RestPort', 'listLoopbackListeners']) {
            backendModuleFns[name]?.mockClear();
        }
    });

    it.each(['v1', 'v2'] as const)('%s: preserves manual title precedence after backend selection', async (version) => {
        harness.detectedVersion = version;
        harness.discoveredPort = 41234;
        const { session, claudeSessionMessages } = createSessionStub([{ message: 'hello', mode: createMode() }]);

        await opencodeRemoteLauncher(session as never);

        const { createOpencodeBackend } = await import('./utils/opencodeBackend');
        const backend = vi.mocked(createOpencodeBackend).mock.results.at(-1)?.value;
        const listener = vi.mocked(backend!.setSessionInfoUpdateListener).mock.calls[0]?.[0];
        expect(listener).toBeTypeOf('function');
        expect(harness.bridgeOptions?.onChangeTitle).toBeTypeOf('function');
        const initialCount = claudeSessionMessages.length;
        listener!({ sessionId: 'acp-session-1', title: 'Native Title' });
        expect(claudeSessionMessages).toHaveLength(initialCount + 1);
        expect(claudeSessionMessages.at(-1)).toMatchObject({ type: 'summary', summary: 'Native Title' });

        harness.bridgeOptions!.onChangeTitle!();
        listener!({ sessionId: 'acp-session-1', title: 'Later Native Title' });
        expect(claudeSessionMessages).toHaveLength(initialCount + 1);
    });

    it('v2: reports one automatic application start without changing turn thinking for preparation', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session, sessionEvents, thinkingChangeCalls } = createSessionStub([{ message: 'normal', mode: createMode() }]);
        harness.promptImpl = async () => {
            const event = harness.eventStreamOptions[0].onEvent!;
            const before = [...thinkingChangeCalls];
            event('session.usage.recorded', { sessionID: 'acp-session-1', source: 'compaction' }, 'evt_preparation');
            expect(sessionEvents.filter(e => e.message === '📦 Compaction started')).toHaveLength(0);
            event('session.compaction.started', { sessionID: 'other', reason: 'auto' }, 'evt_foreign');
            event('session.compaction.started', { sessionID: 'acp-session-1', reason: 'manual' }, 'evt_manual');
            event('session.compaction.started', { sessionID: 'acp-session-1', reason: 'auto' }, 'evt_application');
            event('session.compaction.started', { sessionID: 'acp-session-1', reason: 'auto' }, 'evt_application');
            expect(thinkingChangeCalls).toEqual(before);
        };
        await opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });
        expect(sessionEvents.filter(e => e.message === '📦 Compaction started')).toHaveLength(1);
    });

    it('v2: spawns with only [acp] args + majorVersion and discovers the REST port after the session is established', async () => {
        harness.detectedVersion = 'v2';
        harness.loopbackListeners = [1000];
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        const availability: boolean[] = [];
        const launcherPromise = opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: (available: boolean) => availability.push(available)
        });
        while (compactHarness.v2Calls.length === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await launcherPromise;

        expect(backendHarnessCreateArgs()).toMatchObject({ majorVersion: 'v2', cwd: '/tmp/hapi-opencode-test' });
        expect(backendCreateArgsIncludePortFlags()).toBe(false);
        expect(harness.v2DiscoveryCalls.length).toBe(1);
        expect(harness.v2DiscoveryCalls[0]?.beforeSnapshot.has(1000)).toBe(true);
        expect(harness.v2PasswordCalls).toEqual([{ pid: 4242 }]);
        expect(compactHarness.v2Calls[0]?.baseUrl).toBe('http://127.0.0.1:41234');
        expect(compactHarness.v2Calls[0]?.password).toBe('pw-secret');
        expect(availability[0]).toBe(true);
        expect(harness.v2PasswordCalls).toEqual([{ pid: 4242 }]);
    });

    it('v2: preserves the exact historical target through resume', async () => {
        const projected = [
            { id: 'marker', type: 'compaction', status: 'completed', reason: 'manual', summary: 'retained summary' },
            { id: 'target', type: 'user', text: 'last prompt' }
        ];
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture',
            opencodeSessionId: 'acp-session-1',
            opencodeHistoryCheckpoint: { sessionId: 'acp-session-1', messageIds: ['marker', 'target'],
                userMessageIds: ['target'], localMessageIds: [] },
            conversationHistoryIndexes: { 'local-target': 0 } };
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.servePid = process.pid;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            return Response.json(init?.method === 'POST' ? { data: { id: 'child' } }
                : url.includes('/child/message?') ? { data: [projected[0]], cursor: {} }
                : url.includes('/message?') ? { data: projected, cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } });
        });
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        session.sessionId = 'acp-session-1';
        Object.assign(session.client, { sessionId: 'acp-hapi-session' });
        const pending = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('fork-conversation')).toBe(true));
            expect(harness.clientMetadata?.conversationHistoryIndexes).toEqual({ 'local-target': 0 });
            expect(harness.clientMetadata?.opencodeHistoryCheckpoint).toMatchObject({
                sessionId: 'acp-session-1', messageIds: ['marker', 'target'], userMessageIds: ['target']
            });
            expect(harness.clientMetadata?.conversationHistoryDiverged).not.toBe(true);
            await expect(rpcHandlers.get('fork-conversation')!({ messageLocalId: 'local-target' })).resolves.toMatchObject({
                nativeSessionId: 'child', opencodeHistoryCheckpoint: { sessionId: 'child', messageIds: ['marker'], userMessageIds: [] }
            });
            const post = fetchSpy.mock.calls.find(([, init]) => init?.method === 'POST');
            expect(JSON.parse(post![1]!.body as string)).toEqual({ before: 'target' });
        } finally {
            session.queue.close();
            await pending;
            fetchSpy.mockRestore();
        }
    });

    it('v2: connects history probes and message counts to the discovered authenticated server', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
            const url = String(input);
            return new Response(JSON.stringify(url.includes('/message?')
                ? { data: [], cursor: {} }
                : { paths: { '/api/session/{sessionID}/fork': { post: {} } } }));
        });
        try {
            const { session } = createSessionStub([{ message: 'hello', mode: createMode() }]);
            await opencodeRemoteLauncher(session as never);
            const messageCall = fetchSpy.mock.calls.find(([url]) => String(url).includes('/message?'));
            expect(messageCall).toBeDefined();
            expect(String(messageCall![0])).toContain('http://127.0.0.1:41234/api/session/');
            expect(messageCall![1]?.headers).toMatchObject({
                authorization: 'Basic ' + Buffer.from('opencode:fixture-password').toString('base64')
            });
        } finally {
            fetchSpy.mockRestore();
        }
    });

    it('v2: scopes port discovery to the serve process so an unrelated descendant listener cannot win', async () => {
        // GPT finding: the tree can own other listeners (e.g. a configured
        // MCP server with a lower port). Discovery must scan the serve
        // process only, not the lowest port across the whole tree.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 47777;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        harness.servePid = 999;
        harness.backendPid = 4242;
        compactHarness.preExistingCompactionIds = [];
        compactHarness.triggerV2Impl = async () => ({ kind: 'admitted' as const, compactionId: 'msg_1' });
        compactHarness.pollImpl = async () => ({ status: 'success', text: 'v2 summary text' });
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        // The owned scan was scoped to the serve pid alone (no acpPid, no
        // other descendants).
        // findOpencodeServePid received the whole tree; the owned scan was
        // then scoped to the serve pid it returned (no acpPid, no other
        // descendants).
        expect(harness.servePidCalls).toEqual([[4242]]);
        expect(harness.v2DiscoveryCalls.at(-1)?.ownerPids).toEqual([999]);
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(true);
    });

    it('v2: falls back to compact-unavailable when port discovery or password lookup fails', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = null;
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session, sessionEvents } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        const availability: boolean[] = [];
        await opencodeRemoteLauncher(session as never, {
            onCompactAvailabilityChange: (available: boolean) => availability.push(available)
        });

        expect(compactHarness.calls).toHaveLength(0);
        expect(availability).not.toContain(true);
        expect(sessionEvents.some((event) => String((event as { message?: string }).message ?? '').includes('base URL is not available'))).toBe(true);
        const loggerModule = await import('@/ui/logger');
        expect((loggerModule.logger.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.some((call) => String(call[0]).includes('v2 internal HTTP API discovery failed'))).toBe(true);
    });

    it('v1: keeps the legacy allocateFreePort + --port/--hostname spawn path untouched', async () => {
        harness.detectedVersion = 'v1';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(backendHarnessCreateArgs()).toMatchObject({ port: 48273, hostname: '127.0.0.1' });
        expect(harness.v2DiscoveryCalls).toHaveLength(0);
        expect(harness.v2PasswordCalls).toHaveLength(0);
        expect(compactHarness.calls[0]?.baseUrl).toBe('http://127.0.0.1:48273');
    });
});

describe('opencodeRemoteLauncher v2 compact verification and discovery notice', () => {
    beforeEach(() => {
        compactHarness.calls = [];
        compactHarness.v2Calls = [];
        compactHarness.v2VerifyCalls = [];
        compactHarness.v2VerifyResult = { status: 'success', text: 'v2 summary text' };
        compactHarness.triggerImpl = null;
        compactHarness.triggerV2Impl = null;
        compactHarness.pollImpl = null;
        compactHarness.snapshotV2Impl = null;
        compactHarness.preExistingCompactionIds = [];
        compactHarness.operationEvents = [];
        compactHarness.markerSnapshotCalls = [];
        compactHarness.resultCalls = [];
    });

    afterEach(async () => {
        harness.detectedVersion = null;
        harness.loopbackListeners = [];
        harness.discoveredPort = null;
        harness.discoveredPassword = null;
        harness.backendPid = 4242;
        harness.createBackendArgs = [];
        harness.v2DiscoveryCalls = [];
        harness.v2PasswordCalls = [];
        harness.events = [];
        harness.sessionModelsMetadata = undefined;
        harness.promptCount = 0;
        harness.promptImpl = null;
        compactHarness.calls = [];
        compactHarness.v2Calls = [];
        compactHarness.v2VerifyCalls = [];
        compactHarness.v2VerifyResult = { status: 'success', text: 'v2 summary text' };
        compactHarness.operationEvents = [];
        compactHarness.markerSnapshotCalls = [];
        compactHarness.resultCalls = [];
        const backendModule = await import('./utils/opencodeBackend');
        const backendModuleFns = backendModule as unknown as Record<string, ReturnType<typeof vi.fn>>;
        for (const name of ['createOpencodeBackend', 'detectOpencodeFlavorVersion', 'discoverOpencodeV2RestPort', 'listLoopbackListeners']) {
            backendModuleFns[name]?.mockClear();
        }
    });

    it('v2: verifies the compact via the v2 message GET and never calls the v1 snapshot/result bridge', async () => {
        harness.detectedVersion = 'v2';
        harness.loopbackListeners = [1000];
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(compactHarness.v2Calls).toHaveLength(1);
        expect(compactHarness.v2Calls[0]?.signal).toBeDefined();
        expect(compactHarness.v2VerifyCalls).toEqual([
            { baseUrl: 'http://127.0.0.1:41234', sessionId: 'acp-session-1', password: 'pw-secret', signal: compactHarness.v2VerifyCalls[0]?.signal, expectedCompactionId: 'msg_admitted_1', excludeCompactionIds: null }
        ]);
        expect(compactHarness.markerSnapshotCalls).toHaveLength(0);
        expect(compactHarness.resultCalls).toHaveLength(0);
        expect(compactHarness.operationEvents).toEqual(['triggerV2', 'verifyV2']);
        expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: 'v2 summary text' });
    });

    it('v2: the poll signal stays live between POST admission and verification start (no spurious abort)', async () => {
        // Narrow scope (honest, per sandbox review): this only pins that no
        // abort fires between POST admission and the poll starting. The
        // plain-Stop barrier contract itself is pinned by the dedicated
        // Stop-during-poll test below.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const signalsByPhase: Array<{ phase: string; aborted: boolean }> = [];
        compactHarness.triggerV2Impl = (opts) => {
            signalsByPhase.push({ phase: 'trigger', aborted: opts.signal!.aborted });
            return Promise.resolve({ kind: 'admitted' as const, compactionId: 'msg_admitted_1' });
        };
        compactHarness.pollImpl = (opts) => {
            signalsByPhase.push({ phase: 'poll', aborted: opts.signal!.aborted });
            return Promise.resolve({ status: 'success', text: 'v2 summary text' });
        };
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(signalsByPhase).toEqual([
            { phase: 'trigger', aborted: false },
            { phase: 'poll', aborted: false }
        ]);
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(true);
    });

    it('v2: a plain Stop during the poll holds the barrier — waiting message, thinking kept, no abort; the suppressed outcome never renders', async () => {
        // Decisive barrier test (sandbox review round): with the buggy code
        // (phase advancing to 'verification'), a plain Stop WOULD abort the
        // poll signal and this test fails at the abort assertion. The poll
        // hangs until the test explicitly resolves it, so no timing
        // dependence — the suppression assertion is reached through the
        // actual isCancelled() path, not test cleanup.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        let pollSignal: AbortSignal | undefined;
        let resolvePoll: ((result: { status: string; text?: string; reason?: string }) => void) | null = null;
        compactHarness.pollImpl = (opts) => new Promise((resolve) => {
            pollSignal = opts.signal;
            resolvePoll = resolve as typeof resolvePoll;
        });
        const { session, sessionEvents, rpcHandlers, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);
        const launcherPromise = opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });

        while (!pollSignal) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(pollSignal.aborted).toBe(false);

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        expect(abortHandler).toBeDefined();
        await Promise.race([
            abortHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('plain Stop did not settle during v2 poll')), 2000))
        ]);

        // Barrier held: a plain Stop must NOT abort the poll signal. On the
        // buggy pre-fix code the phase would be 'verification' and this
        // signal would be aborted — making this the regression guard.
        expect(pollSignal.aborted).toBe(false);
        // The waiting decision keeps thinking on (server work continues).
        expect(session.thinking).toBe(true);
        expect(sessionEvents.filter((event) => event.type === 'message').map((event) => event.message))
            .toEqual(['📦 Compaction started']);

        // Settle the poll with a terminal success: the outcome must be
        // suppressed by the Stop (isCancelled), never rendered.
        resolvePoll!({ status: 'success', text: 'late v2 summary' });
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not finish after suppressed poll')), 5000))
        ]);
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(false);
        expect(sessionEvents.some((event) => (event as { message?: string }).message?.includes('late v2 summary'))).toBe(false);
    });

    it('v2: a plain Stop landing before POST admission does not skip verification — barrier held until terminal', async () => {
        // Bot round-2 finding: suppress-only Stop (no abort) used to exit
        // between admission and polling, releasing the FIFO barrier while
        // the server-side compaction was still pending. The poll must run
        // even when compactResultSuppressed is already set.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const postGate: { resolve: (() => void) | null } = { resolve: null };
        let pollStarted = false;
        compactHarness.triggerV2Impl = () => new Promise((resolve) => {
            postGate.resolve = () => resolve({ kind: 'admitted' as const, compactionId: 'msg_admitted_1' });
        });
        compactHarness.pollImpl = () => {
            pollStarted = true;
            return Promise.resolve({ status: 'success', text: 'v2 summary text' });
        };
        const { session, sessionEvents, rpcHandlers, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);
        const launcherPromise = opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });

        while (!postGate.resolve) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        // Plain Stop lands while the POST is still pending.
        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        await Promise.race([
            abortHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('plain Stop did not settle during POST')), 2000))
        ]);
        expect(session.thinking).toBe(true);

        // Admission returns after the Stop: verification must still run.
        postGate.resolve!();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(pollStarted).toBe(true);
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not finish after suppressed compact')), 5000))
        ]);

        // The terminal outcome is suppressed (Stop asked for that), but the
        // barrier was held through the poll — no early 'idle' release.
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(false);
    });

    it('v2: recovers the admitted compaction via the pre-POST snapshot when the POST body is unreadable — barrier held, no guessing', async () => {
        // Bot round-3 finding: exiting unverified on an unreadable POST body
        // released the barrier while the admitted compaction was still
        // running. The pre-POST id snapshot recovers identity: the next new
        // compaction entry must be ours, and the poll waits for it.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        compactHarness.preExistingCompactionIds = ['msg_before_1'];
        compactHarness.triggerV2Impl = async () => ({ kind: 'admitted' as const, compactionId: null });
        compactHarness.pollImpl = (opts) => {
            // The bridge would exclude msg_before_1; simulate recovery: poll
            // resolves with the summary once "our" entry lands.
            expect(opts.expectedCompactionId).toBeNull();
            expect(opts.excludeCompactionIds).toEqual(['msg_before_1']);
            return Promise.resolve({ status: 'success', text: 'recovered summary' });
        };
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: 'recovered summary' });
    });

    it('v2: a failed pre-POST snapshot refuses admission — no POST, no poll, failure reported', async () => {
        // Bot round-3 Major: admitting without a recovery boundary released
        // the barrier while server-side compaction ran. Admission is now
        // refused up front.
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        compactHarness.preExistingCompactionIds = null;
        let postCalled = false;
        let pollCalled = false;
        compactHarness.triggerV2Impl = () => {
            postCalled = true;
            return Promise.resolve({ kind: 'admitted' as const, compactionId: 'msg_x' });
        };
        compactHarness.pollImpl = () => {
            pollCalled = true;
            return Promise.resolve({ status: 'success', text: 'should never be used' });
        };
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(postCalled).toBe(false);
        expect(pollCalled).toBe(false);
        expect(sessionEvents.some((event) => (event as { message?: string }).message?.includes('identity snapshot failed'))).toBe(true);
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(false);
    });

    it('v2: a plain Stop during the identity snapshot exits cancelled — no POST, no refusal failure rendered', async () => {
        // Pins the abort ordering: signal.aborted must be checked before the
        // null-snapshot refusal, or a user abort would render
        // "identity snapshot failed".
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const snapshotGate: { signal: AbortSignal | null } = { signal: null };
        compactHarness.snapshotV2Impl = (signal: AbortSignal | null) => new Promise((resolve) => {
            snapshotGate.signal = signal;
            signal?.addEventListener('abort', () => resolve(null));
        });
        const { session, sessionEvents, rpcHandlers } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);
        const launcherPromise = opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: () => {} });

        while (!snapshotGate.signal) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        const abortHandler = rpcHandlers.get('abort') as (() => Promise<void>) | undefined;
        await Promise.race([
            abortHandler!(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('plain Stop did not settle during v2 snapshot')), 2000))
        ]);

        expect(snapshotGate.signal?.aborted).toBe(true);
        session.queue.close();
        await Promise.race([
            launcherPromise,
            new Promise((_, reject) => setTimeout(() => reject(new Error('launcher did not finish after snapshot abort')), 5000))
        ]);
        // Nothing was admitted and no refusal failure rendered for the abort.
        expect(compactHarness.v2Calls).toHaveLength(0);
        expect(sessionEvents.some((event) => (event as { message?: string }).message?.includes('identity snapshot failed'))).toBe(false);
        expect(sessionEvents.some((event) => (event as { message?: string }).message === '📦 Compaction failed')).toBe(false);
    });

    it('v2: reports the verified failure reason through the same state machine', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'pw-secret';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        compactHarness.v2VerifyResult = { status: 'failed', reason: 'provider exploded' };
        const { session, sessionEvents, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        expect(sessionEvents.some((event) => (event as { message?: string }).message === '📦 Compaction failed: provider exploded')).toBe(true);
        expect(sentAgentMessages.some((event) => (event as { type?: string }).type === 'compact-summary')).toBe(false);
    });

    it('v2: notifies the session once when discovery fails, without compact availability', async () => {
        harness.detectedVersion = 'v2';
        harness.discoveredPort = null;
        harness.sessionModelsMetadata = { currentModelId: 'ollama/x', availableModels: [] };
        const { session, sessionEvents } = createSessionStub([{ message: '', mode: createCompactMode('ollama/x') }]);

        await opencodeRemoteLauncher(session as never, {});

        const notice = sessionEvents.find((event) => String((event as { message?: string }).message ?? '').includes('OpenCode v2 internal API discovery failed'));
        expect(notice).toBeDefined();
        expect(String((notice as { message?: string }).message)).toContain('upstream retry status and /compact are unavailable');
    });
});

describe('OpenCode v2 ACP on Windows', () => {
    function useWindowsAcp() {
        harness.detectedVersion = 'v2';
        harness.discoverV2Rest = false;
        return (sessionId: string, update: unknown) => {
            const handler = harness.createBackendArgs[0]?.onSessionUpdate as (id: string, update: unknown) => void;
            handler(sessionId, update);
        };
    }

    it('skips REST discovery and reports only current-session ACP retries and the verified compact summary', async () => {
        const notify = useWindowsAcp();
        const retry = (pending: unknown, sessionId = 'acp-session-1') => notify(sessionId, {
            sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': pending }
        });
        const compact = (compactionId: string, status: string, text?: string) => ({
            sessionUpdate: 'compaction_update', compactionId, status, summary: [{ type: 'text', text }]
        });
        const firstRetry = { attempt: 2, error: { message: 'Rate limited', response: { body: 'private fixture data' } } };
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) {
                retry(firstRetry, 'another-session');
                retry(firstRetry);
                retry(firstRetry);
                retry(null);
                retry(firstRetry);
                return;
            }
            notify('acp-session-1', compact('old', 'completed', 'old summary'));
            notify('acp-session-1', compact('current', 'in_progress'));
            notify('another-session', compact('current', 'completed', 'foreign summary'));
            notify('acp-session-1', compact('current', 'completed', 'native summary'));
        };
        const { session, claudeSessionMessages, sentAgentMessages } = createSessionStub([
            { message: 'hello', mode: createMode(), localId: 'prompt' },
            { message: '', mode: createCompactMode(), localId: 'compact' }
        ]);
        const availability: boolean[] = [];

        await opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: value => availability.push(value) });

        expect(availability).toContain(true);
        expect(harness.v2DiscoveryCalls).toHaveLength(0);
        expect(harness.v2PasswordCalls).toHaveLength(0);
        expect(harness.eventStreamOptions).toHaveLength(0);
        expect(harness.promptContents.at(-1)).toEqual([{ type: 'text', text: '/compact' }]);
        expect(claudeSessionMessages).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
            subtype: 'api_error', retryAttempt: 1, error: { message: 'Rate limited (attempt 1)' }
        })));
        expect(sentAgentMessages.filter(message => (message as { type: string }).type === 'compact-summary'))
            .toEqual([{ type: 'compact-summary', summary: 'native summary' }]);
    });

    it('accepts native provider compaction without a text summary', async () => {
        const notify = useWindowsAcp();
        harness.promptImpl = async () => {
            const update = { sessionUpdate: 'compaction_update', compactionId: 'native' };
            notify('acp-session-1', { ...update, status: 'in_progress' });
            notify('acp-session-1', { ...update, status: 'completed', summary: null });
        };
        const { session, sentAgentMessages } = createSessionStub([{ message: '', mode: createCompactMode() }]);
        await opencodeRemoteLauncher(session as never);
        expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: '' });
    });

    it('does not send compact as a prompt when the agent did not advertise it', async () => {
        useWindowsAcp();
        harness.advertisesCompact = false;
        const availability: boolean[] = [];
        const { session } = createSessionStub([{ message: '', mode: createCompactMode() }]);
        await opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: value => availability.push(value) });
        expect(availability).not.toContain(true);
        expect(harness.promptContents).toHaveLength(0);
    });

    it('waits for the current session to advertise a startup-queued compact without signaling teardown', async () => {
        const notify = useWindowsAcp();
        harness.advertisesCompact = false;
        harness.commandCatalogPending = true;
        harness.promptImpl = async () => {
            const update = { sessionUpdate: 'compaction_update', compactionId: 'early' };
            notify('acp-session-1', { ...update, status: 'in_progress' });
            notify('acp-session-1', { ...update, status: 'completed', summary: [{ type: 'text', text: 'early compact' }] });
        };
        const availability: boolean[] = [];
        const { session, thinkingChangeCalls, sentAgentMessages } = createSessionStub([{
            message: '', mode: createCompactMode(), localId: 'early'
        }], { keepOpen: true });
        const run = opencodeRemoteLauncher(session as never, { onCompactAvailabilityChange: value => availability.push(value) });
        try {
            await vi.waitFor(() => expect(thinkingChangeCalls).toContain(true));
            expect(availability).toEqual([]);
            expect(harness.promptContents).toHaveLength(0);
            harness.onAvailableCommandsUpdate?.('another-session');
            expect(availability).toEqual([]);
            harness.advertisesCompact = true;
            harness.onAvailableCommandsUpdate?.('acp-session-1');
            await vi.waitFor(() => expect(sentAgentMessages).toContainEqual({ type: 'compact-summary', summary: 'early compact' }));
            expect(availability).toEqual([true]);
        } finally {
            session.queue.close();
            await run;
        }
        expect(availability).toEqual([true, false]);
        expect(harness.onAvailableCommandsUpdate).toBeNull();
    });

    it('cancels a startup-queued compact while waiting for the command catalog', async () => {
        useWindowsAcp();
        harness.advertisesCompact = false;
        harness.commandCatalogPending = true;
        const { session, rpcHandlers, sessionEvents, thinkingChangeCalls } = createSessionStub([{
            message: '', mode: createCompactMode(), localId: 'early'
        }], { keepOpen: true });
        const run = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(thinkingChangeCalls).toContain(true));
            await rpcHandlers.get('abort')!({});
            await vi.waitFor(() => expect(sessionEvents).toContainEqual({ type: 'ready' }));
            harness.advertisesCompact = true;
            harness.onAvailableCommandsUpdate?.('acp-session-1');
            expect(harness.promptContents).toHaveLength(0);
        } finally {
            session.queue.close();
            await run;
        }
    });

    it('keeps a stopped compact result out of the timeline', async () => {
        const notify = useWindowsAcp();
        const { session, rpcHandlers, sentAgentMessages } = createSessionStub([
            { message: '', mode: createCompactMode(), localId: 'compact' }
        ], { keepOpen: true });
        harness.hangPrompt = true;
        const run = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(harness.resolvePrompt).toBeTypeOf('function'));
            notify('acp-session-1', { sessionUpdate: 'compaction_update', compactionId: 'stopped', status: 'in_progress' });
            await rpcHandlers.get('abort')!({});
            expect(harness.cancelPrompt).toHaveBeenCalledWith('acp-session-1');
            notify('acp-session-1', {
                sessionUpdate: 'compaction_update', compactionId: 'stopped', status: 'completed',
                summary: [{ type: 'text', text: 'late summary' }]
            });
        } finally {
            harness.resolvePrompt?.();
            session.queue.close();
            await run;
        }
        expect(sentAgentMessages).not.toContainEqual({ type: 'compact-summary', summary: 'late summary' });
    });
});

describe('opencodeRemoteLauncher child-exit recovery', () => {
    function enableRecovery(): OpenCodeRuntimeGate {
        harness.recoverChildExit = true;
        harness.detectedVersion = 'v2';
        harness.detectedRelease = '2.3.2';
        harness.discoverV2Rest = false;
        return new OpenCodeRuntimeGate();
    }

    it('answers the next prompt in the same native session after the child dies', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        const loaded: string[] = [];
        harness.loadSessionImpl = async () => { loaded.push('native-1'); return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                session.queue.push('second', createMode(), 'two');
            } else {
                session.queue.close();
            }
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loaded).toHaveLength(2);
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain('second');
    });

    it('answers the next prompt in the same native session after the child dies in a fresh launch', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        // A fresh remote launch has no native id yet.
        Object.assign(session, { sessionId: null, runtimeGate: gate });
        const created: string[] = [];
        const loaded: string[] = [];
        harness.newSessionImpl = async () => { created.push('native-1'); return 'native-1'; };
        harness.loadSessionImpl = async () => { loaded.push('native-1'); return 'native-1'; };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                session.queue.push('second', createMode(), 'two');
            } else {
                session.queue.close();
            }
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(created).toEqual(['native-1']);
        expect(loaded).toEqual(['native-1']);
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain('second');
    });

    it('fences the session when a replacement dies during the native load and the writer stays unverified', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects++;
            // The first teardown confirms the old writer; the replacement's
            // teardown cannot confirm it.
            harness.verifyTerminationResult = disconnects > 1 ? false : true;
        };
        let loads = 0;
        harness.loadSessionImpl = async () => {
            loads++;
            if (loads === 1) return 'native-1';
            // The replacement dies while it loads the native conversation.
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            return await new Promise<string>(() => {});
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(2);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('keeps a Switch that was already requested when the child dies', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let switching: Promise<unknown> | undefined;
        harness.promptImpl = async () => {
            switching = Promise.resolve(rpcHandlers.get('switch')!({}));
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('switch');
        await switching;
        expect(loads).toBe(1);
        expect(harness.createBackendArgs).toHaveLength(1);
        expect(gate.recoveryPending).toBe(false);
    });


    it('does not load a recovery replacement whose writer capture is incomplete', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.disconnectImpl = async () => {
            harness.hasWriterCapture = false;
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
        const replacementDisconnect = harness.createdBackends[1]?.disconnect as ReturnType<typeof vi.fn> | undefined;
        expect(replacementDisconnect).toHaveBeenCalledWith(expect.objectContaining({ verifyTermination: true }));
    });
    it('does not reload when the writer cannot be confirmed stopped', async () => {
        const gate = enableRecovery();
        harness.verifyTerminationResult = false;
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(harness.createBackendArgs).toHaveLength(1);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('reports a reserved rewind as rejected once when recovery fences', async () => {
        const gate = enableRecovery();
        harness.verifyTerminationResult = false;
        const operation = {
            operationId: 'op-fence-1',
            nativeSessionId: 'native-1',
            nativeMessageId: 'u1',
            workerId: gate.workerId,
            workerPid: process.pid,
            workerStartMarker: getProcessStartMarker(process.pid)!,
            requestedLocalId: 'one',
            cutoffSeq: 1,
            sourceEpoch: 0,
            sourceMaxSeq: 1,
            reservationVersion: 1,
            sourceTranscriptHash: 'a'.repeat(64),
            phase: 'reserved'
        } satisfies OpenCodeRewindOperation;
        harness.clientMetadata = { ...harness.clientMetadata, opencodeSessionId: 'native-1' };
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }]);
        const reportOpenCodeRewind = vi.fn(async (report: OpenCodeRewindReport) => {
            const rejected = { ...report.operation, phase: 'rejected' as const };
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: rejected };
            return rejected;
        });
        Object.assign(session.client, { reportOpenCodeRewind });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.promptImpl = async () => {
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation };
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(gate.fenced).toBe(true);
        expect(reportOpenCodeRewind).toHaveBeenCalledTimes(1);
        expect(reportOpenCodeRewind).toHaveBeenCalledWith(expect.objectContaining({ phase: 'rejected' }));
    });

    it('retries a failed reserved rewind refusal report while fenced', async () => {
        const gate = enableRecovery();
        harness.verifyTerminationResult = false;
        const operation = {
            operationId: 'op-fence-fail-1',
            nativeSessionId: 'native-1',
            nativeMessageId: 'u1',
            workerId: gate.workerId,
            workerPid: process.pid,
            workerStartMarker: getProcessStartMarker(process.pid)!,
            requestedLocalId: 'one',
            cutoffSeq: 1,
            sourceEpoch: 0,
            sourceMaxSeq: 1,
            reservationVersion: 1,
            sourceTranscriptHash: 'a'.repeat(64),
            phase: 'reserved'
        } satisfies OpenCodeRewindOperation;
        harness.clientMetadata = { ...harness.clientMetadata, opencodeSessionId: 'native-1' };
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
            const reportOpenCodeRewind = vi.fn(async (report: OpenCodeRewindReport) => {
                if (reportOpenCodeRewind.mock.calls.length === 1) throw new Error('report failed');
                const rejected = { ...report.operation, phase: 'rejected' as const };
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: rejected };
                return rejected;
            });
            Object.assign(session.client, { reportOpenCodeRewind });
            Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
            harness.loadSessionImpl = async () => 'native-1';
            harness.promptImpl = async () => {
                harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation };
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            };

            await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
            expect(gate.fenced).toBe(true);
            expect(reportOpenCodeRewind).toHaveBeenCalledTimes(2);
            expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            expect(unhandled).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('fences instead of restarting when the writer cannot be verified stopped after the teardown began', async () => {
        const gate = enableRecovery();
        harness.verifyTerminationResult = false;
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.promptImpl = async () => {
            // The stdio breaks first; the confirmed child exit only arrives
            // once the teardown is already running.
            harness.exitListener?.(new Error('ACP transport closed'), { childProcessExited: false });
        };
        harness.disconnectImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('fences the session when the replacement loads a different native id', async () => {
        const gate = enableRecovery();
        const { session, sentAgentMessages, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => ++loads === 1 ? 'native-1' : 'another-native-id';
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(2);
        expect(harness.promptCount).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(gate.fenceReason).toContain('OpenCode recovery loaded a different native session');
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
        expect(sentAgentMessages).not.toContainEqual(expect.objectContaining({ type: 'text', text: 'second' }));
    });

    it('keeps the session alive when Stop arrives during recovery and resumes on the next message', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers, sessionEvents } = createSessionStub([
            { message: 'first', mode: createMode() }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseRestart!: () => void;
        const restartHeld = new Promise<void>(resolve => { releaseRestart = resolve; });
        harness.loadSessionImpl = async () => {
            if (++loads === 1) return 'native-1';
            await restartHeld;
            return 'native-1';
        };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            } else {
                session.queue.close();
            }
        };

        let settled = false;
        const running = opencodeRemoteLauncher(session as never).finally(() => { settled = true; });
        await vi.waitFor(() => expect(loads).toBe(2));
        await Promise.resolve(rpcHandlers.get('abort')!({}));
        expect(sessionEvents.some(event => String(event.message ?? '').includes('Recovery continues'))).toBe(true);
        expect(settled).toBe(false);
        releaseRestart();
        session.queue.push('resumed', createMode(), 'two');

        await expect(running).resolves.toBe('exit');
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain('resumed');
        expect(gate.fenced).toBe(false);
    });

    it('refuses Switch, handoff, fork and rewind while the restart is pending', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        // runOpencode owns the real HandoffLocal handler; the recovery must
        // not replace it with a temporary one.
        const realHandoff = vi.fn(async () => { gate.assertHandoffAllowed(); return { switched: true }; });
        rpcHandlers.set('handoff-local', realHandoff);
        harness.loadSessionImpl = async () => 'native-1';
        let releaseRestart!: () => void;
        const restartHeld = new Promise<void>(resolve => { releaseRestart = resolve; });
        let loads = 0;
        harness.loadSessionImpl = async () => {
            if (++loads === 1) return 'native-1';
            await restartHeld;
            return 'native-1';
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        const running = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(rpcHandlers.get('switch')).toBeTypeOf('function'));
        await vi.waitFor(() => expect(loads).toBe(2));
        for (const method of ['switch', 'handoff-local', 'fork-conversation']) {
            const handler = rpcHandlers.get(method);
            expect(handler).toBeTypeOf('function');
            await expect(handler!({})).rejects.toThrow(/OpenCode is recovering/);
        }
        expect(rpcHandlers.get('handoff-local')).toBe(realHandoff);
        releaseRestart();
        session.queue.close();
        await running;
    });

    it('keeps the recovery gate closed when a replacement dies during an eager startup RPC', async () => {
        const gate = enableRecovery();
        harness.sessionModelsMetadata = { currentModelId: 'opencode/default', availableModels: [] };
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        session.model = 'opencode/default';
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let disconnects = 0;
        const recoveryPendingAtDisconnect: boolean[] = [];
        harness.disconnectImpl = async () => {
            disconnects += 1;
            recoveryPendingAtDisconnect.push(gate.recoveryPending);
            if (disconnects > 1) harness.verifyTerminationResult = false;
        };
        harness.setModelImpl = async () => {
            if (loads >= 2) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                throw new Error('ACP process exited');
            }
        };
        harness.promptImpl = async () => {
            session.model = 'opencode/big-pickle';
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(2);
        expect(recoveryPendingAtDisconnect.at(-1)).toBe(true);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('withdraws rewind availability during recovery and restores it once the replacement is ready', async () => {
        const gate = enableRecovery();
        harness.discoverV2Rest = true;
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.servePid = process.pid;
        // Capability probe: both native revert routes present, so nativeRewindSupported is true.
        // No backend model metadata, so the replacement attempts a startup model RPC.
        harness.sessionModelsMetadata = undefined;
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'native-1',
            opencodeHistoryCheckpoint: { sessionId: 'native-1', messageIds: [], userMessageIds: [], localMessageIds: [] },
            conversationHistoryIndexes: {}, capabilities: {} };
        const { session } = createSessionStub([], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate, model: 'ollama/switched' });
        let loads = 0;
        let releaseRestart!: () => void;
        const restartHeld = new Promise<void>(resolve => { releaseRestart = resolve; });
        harness.loadSessionImpl = async () => { ++loads; return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        // Hold the replacement's startup model RPC pending (recovery not ready).
        harness.setModelImpl = async () => { if (loads >= 2) await restartHeld; };
        harness.promptImpl = async () => {};
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'native-1' } });
        });
        const rewindAdvertised = () =>
            (harness.clientMetadata?.capabilities as { conversationHistory?: { rewindToMessage?: boolean } } | undefined)
                ?.conversationHistory?.rewindToMessage === true;
        const running = opencodeRemoteLauncher(session as never);
        try {
            // The initial writer advertises rewind once ready.
            await vi.waitFor(() => expect(harness.exitListener).not.toBeNull());
            await vi.waitFor(() => expect(rewindAdvertised()).toBe(true));
            const updatesBeforeRecovery = harness.metadataUpdates.length;
            const setModelCallsBeforeRecovery = harness.setModelArgs.length;

            // Child death starts recovery.
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            await vi.waitFor(() => expect(gate.recoveryPending).toBe(true));
            await vi.waitFor(() => expect(loads).toBe(2));
            // Replacement finished entry reconciliation; its startup model RPC is pending, recovery not ready.
            await vi.waitFor(() => expect(harness.setModelArgs.length).toBeGreaterThan(setModelCallsBeforeRecovery));
            expect(gate.recoveryPending).toBe(true);
            await vi.waitFor(() => expect(rewindAdvertised()).toBe(false));
            const windowEnd = harness.metadataUpdates.length;
            // No metadata publish in the recovery window advertises rewind.
            expect(harness.metadataUpdates.slice(updatesBeforeRecovery, windowEnd)
                .some(update => (update as { capabilities?: { conversationHistory?: { rewindToMessage?: boolean } } })
                    .capabilities?.conversationHistory?.rewindToMessage === true)).toBe(false);

            // Replacement finishes all post-load setup; availability is restored.
            releaseRestart();
            await vi.waitFor(() => expect(gate.recoveryPending).toBe(false));
            await vi.waitFor(() => expect(rewindAdvertised()).toBe(true));
            expect(gate.fenced).toBe(false);
        } finally {
            releaseRestart();
            harness.setModelImpl = null;
            harness.sessionModelsMetadata = undefined;
            session.queue.close();
            await running.catch(() => {});
            fetchSpy.mockRestore();
        }
    });

    it('restores replacement rewind only after registration succeeds once the metadata lock drains', async () => {
        const gate = enableRecovery();
        harness.discoverV2Rest = true;
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.servePid = process.pid;
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'native-1',
            opencodeHistoryCheckpoint: { sessionId: 'native-1', messageIds: [], userMessageIds: [], localMessageIds: [] },
            conversationHistoryIndexes: {}, capabilities: {} };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { ++loads; return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        harness.promptImpl = async () => {};
        let replacementFlushes = 0;
        let registrationFlushTimedOut = false;
        let metadataLockDrained = false;
        const flushMetadata = vi.fn(async () => {
            if (loads < 2) return true;
            replacementFlushes++;
            if (replacementFlushes === 3 && !registrationFlushTimedOut) {
                registrationFlushTimedOut = true;
                return false;
            }
            return !registrationFlushTimedOut || metadataLockDrained;
        });
        Object.assign(session.client, { flushMetadata });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
            const url = String(input);
            if (url.includes('/message?')) return Response.json({ data: [], cursor: {} });
            if (url.endsWith('/active')) return Response.json({ data: {} });
            if (url.endsWith('/inbox')) return Response.json({ data: [] });
            if (url.endsWith('/doc') || url.endsWith('/openapi.json')) return Response.json({ paths: {
                '/api/session/{sessionID}/fork': {}, '/api/session/{sessionID}/revert/stage': {}, '/api/session/{sessionID}/revert/commit': {} } });
            return Response.json({ data: { id: 'native-1' } });
        });
        const rewindAdvertised = () =>
            (harness.clientMetadata?.capabilities as { conversationHistory?: { rewindToMessage?: boolean } } | undefined)
                ?.conversationHistory?.rewindToMessage === true;
        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(harness.exitListener).not.toBeNull());
            await vi.waitFor(() => expect(rewindAdvertised()).toBe(true));
            const initialHandler = rpcHandlers.get(RPC_METHODS.RewindConversation);

            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            await vi.waitFor(() => expect(loads).toBe(2));
            await vi.waitFor(() => expect(registrationFlushTimedOut).toBe(true));
            const staleTeardownHandler = rpcHandlers.get(RPC_METHODS.RewindConversation);
            expect(staleTeardownHandler).toBeTypeOf('function');
            expect(staleTeardownHandler).not.toBe(initialHandler);
            await vi.waitFor(() => expect(gate.recoveryPending).toBe(false));

            expect(rewindAdvertised()).toBe(false);
            expect(rpcHandlers.get(RPC_METHODS.RewindConversation)).toBe(staleTeardownHandler);

            metadataLockDrained = true;
            await vi.waitFor(() => expect(rpcHandlers.get(RPC_METHODS.RewindConversation)).not.toBe(staleTeardownHandler), { timeout: 5_000 });
            await vi.waitFor(() => expect(rewindAdvertised()).toBe(true));
        } finally {
            metadataLockDrained = true;
            session.queue.close();
            await running.catch(() => {});
            fetchSpy.mockRestore();
        }
    });

    it('opens the recovery gate once the replacement finished its native entry', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseRestart!: () => void;
        const restartHeld = new Promise<void>(resolve => { releaseRestart = resolve; });
        harness.loadSessionImpl = async () => {
            if (++loads === 1) return 'native-1';
            await restartHeld;
            return 'native-1';
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        const running = opencodeRemoteLauncher(session as never);
        await vi.waitFor(() => expect(loads).toBe(2));
        expect(gate.recoveryPending).toBe(true);
        releaseRestart();
        await vi.waitFor(() => expect(gate.recoveryPending).toBe(false));
        session.queue.close();
        await expect(running).resolves.toBe('exit');
    });

    it('leaves a refused rewind to normal entry reconciliation and sends a prompt after recovery', async () => {
        const gate = enableRecovery();
        harness.discoverV2Rest = true;
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.servePid = process.pid;
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [], paths: {} }));
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'native-1',
            capabilities: { conversationHistory: { rewindToMessage: true } } };
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        const reportOpenCodeRewind = vi.fn(async (report: OpenCodeRewindReport) => {
            const operation = { ...report.operation, phase: 'rejected' as const };
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation };
            return operation;
        });
        Object.assign(session.client, { reportOpenCodeRewind });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseRestart!: () => void;
        const restartHeld = new Promise<void>(resolve => { releaseRestart = resolve; });
        harness.loadSessionImpl = async () => {
            if (++loads === 1) return 'native-1';
            await restartHeld;
            return 'native-1';
        };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            session.queue.close();
        };
        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.has('switch')).toBe(true));
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            await vi.waitFor(() => expect(loads).toBe(2));
            const operation = {
                operationId: 'op-1', nativeSessionId: 'native-1', nativeMessageId: 'u1',
                workerId: gate.workerId, workerPid: process.pid, workerStartMarker: getProcessStartMarker(process.pid)!,
                requestedLocalId: 'one', cutoffSeq: 1, sourceEpoch: 0, sourceMaxSeq: 1,
                reservationVersion: 1, sourceTranscriptHash: 'a'.repeat(64), phase: 'reserved'
            } satisfies OpenCodeRewindOperation;
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation };
            await expect(rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'one', opencodeRewind: operation }))
                .rejects.toThrow(/OpenCode is recovering/);
            expect(reportOpenCodeRewind).not.toHaveBeenCalled();
            releaseRestart();
            await vi.waitFor(() => expect(gate.recoveryPending).toBe(false));
            expect(reportOpenCodeRewind).toHaveBeenCalledWith({ operation, phase: 'rejected' });
            session.queue.push('after-recovery', createMode(), 'two');
            await vi.waitFor(() => expect(texts).toContainEqual(expect.stringContaining('after-recovery')));
            await expect(running).resolves.toBe('exit');
        } finally {
            releaseRestart();
            session.queue.close();
            fetchSpy.mockRestore();
        }
    });

    it('reports a reserved rewind as rejected once and still refuses a rewind RPC while fenced', async () => {
        const gate = enableRecovery();
        harness.verifyTerminationResult = false;
        const operation = {
            operationId: 'op-fence-rpc-1',
            nativeSessionId: 'native-1',
            nativeMessageId: 'u1',
            workerId: gate.workerId,
            workerPid: process.pid,
            workerStartMarker: getProcessStartMarker(process.pid)!,
            requestedLocalId: 'one',
            cutoffSeq: 1,
            sourceEpoch: 0,
            sourceMaxSeq: 1,
            reservationVersion: 1,
            sourceTranscriptHash: 'a'.repeat(64),
            phase: 'reserved'
        } satisfies OpenCodeRewindOperation;
        harness.clientMetadata = { ...harness.clientMetadata, opencodeSessionId: 'native-1' };
        const reportOpenCodeRewind = vi.fn(async (report: OpenCodeRewindReport) => {
            const rejected = { ...report.operation, phase: 'rejected' as const };
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: rejected };
            return rejected;
        });
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session.client, { reportOpenCodeRewind });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.promptImpl = async () => {
            harness.clientMetadata = { ...harness.clientMetadata, opencodeRewind: operation };
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(gate.fenced).toBe(true);

        await expect(rpcHandlers.get('rewind-conversation')!({ messageLocalId: 'one', opencodeRewind: operation }))
            .rejects.toThrow();
        expect(reportOpenCodeRewind).toHaveBeenCalledTimes(1);
        expect(reportOpenCodeRewind).toHaveBeenCalledWith({ operation, phase: 'rejected' });
    });

    it('keeps a clear that owns the terminal transition when the child dies during the hub reservation', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: '', mode: createClearMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let releaseReservation!: () => void;
        const reservationHeld = new Promise<void>(resolve => { releaseReservation = resolve; });
        const onClearRequested = vi.fn(async () => {
            // The child dies while the hub reservation is still pending.
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            await reservationHeld;
        });
        const onClearCleanupComplete = vi.fn(async () => {});
        const onRecoveryClearLatchRelease = vi.fn();

        const running = opencodeRemoteLauncher(session as never, {
            onClearRequested,
            onClearCleanupComplete,
            onRecoveryClearLatchRelease
        });
        await vi.waitFor(() => expect(onClearRequested).toHaveBeenCalledTimes(1));
        releaseReservation();
        await expect(running).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(harness.createBackendArgs).toHaveLength(1);
        expect(onClearCleanupComplete).toHaveBeenCalledTimes(1);
        expect(onRecoveryClearLatchRelease).not.toHaveBeenCalled();
    });

    it('requeues a configuration RPC that the child exit rejected', async () => {
        const gate = enableRecovery();
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
        };
        const { session } = createSessionStub([
            { message: 'held', mode: createModeWithEffort(undefined, 'high'), localId: 'one' }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        let configCalls = 0;
        harness.setConfigOptionImpl = async () => {
            configCalls++;
            if (configCalls > 1) return;
            // The child dies while the effort RPC is in flight, so the RPC is
            // rejected instead of answered.
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            throw new Error('ACP transport closed');
        };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            session.queue.close();
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(texts).toHaveLength(1);
        expect(texts[0]).toContain('held');
    });

    it('requeues input that was never handed to the transport', async () => {
        const gate = enableRecovery();
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
        };
        const { session } = createSessionStub([
            { message: 'held', mode: createModeWithEffort(undefined, 'high'), localId: 'one' }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        harness.setConfigOptionImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        harness.promptImpl = async () => { session.queue.close(); };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(harness.promptCount).toBe(1);
        const part = harness.promptContents[0]?.[0];
        expect(part && 'text' in part ? String(part.text) : '').toContain('held');
    });

    it('answers the next prompt in the same native session when the confirmed exit was never observed', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        const loaded: string[] = [];
        harness.loadSessionImpl = async () => { loaded.push('native-1'); return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                // The stdin write breaks first. The teardown owns the child
                // before its exit arrives, so the confirmed exit is never
                // reported to the launcher.
                harness.exitListener?.(new Error('ACP transport closed'), { childProcessExited: false });
                session.queue.push('second', createMode(), 'two');
            } else {
                session.queue.close();
            }
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loaded).toHaveLength(2);
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain('second');
    });

    it('fences a replacement when release eligibility is lost before load', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects++;
            if (disconnects === 1) {
                harness.recoverChildExit = false;
                harness.detectedRelease = '2.4.0';
            }
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('does not restart after a local/remote switch when the restart allowance was already consumed', async () => {
        const gate = enableRecovery();
        const first = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        Object.assign(first.session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                first.session.queue.push('after-recovery', createMode(), 'two');
            } else {
                first.session.queue.close();
            }
        };
        await expect(opencodeRemoteLauncher(first.session as never)).resolves.toBe('exit');
        expect(loads).toBe(2);

        const before = harness.createBackendArgs.length;
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        const second = createSessionStub([{ message: 'again', mode: createMode(), localId: 'three' }]);
        Object.assign(second.session, { sessionId: 'native-1', runtimeGate: gate });

        await expect(opencodeRemoteLauncher(second.session as never)).resolves.toBe('exit');
        expect(harness.createBackendArgs.length).toBe(before + 1);
        expect(second.sessionEvents.some(event => String(event.message ?? '').includes('Recovering the session'))).toBe(false);
    });

    it('a loss after the restart allowance is spent ends without a recovery message', async () => {
        const gate = enableRecovery();
        const first = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        Object.assign(first.session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.promptImpl = async () => {
            if (harness.promptCount === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                first.session.queue.push('after-recovery', createMode(), 'two');
            } else {
                first.session.queue.close();
            }
        };
        await expect(opencodeRemoteLauncher(first.session as never)).resolves.toBe('exit');

        const addMessage = vi.spyOn(MessageBuffer.prototype, 'addMessage');
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        const second = createSessionStub([{ message: 'again', mode: createMode(), localId: 'three' }]);
        Object.assign(second.session, { sessionId: 'native-1', runtimeGate: gate });
        try {
            await expect(opencodeRemoteLauncher(second.session as never)).resolves.toBe('exit');
            const recovering = addMessage.mock.calls.some(call => String(call[0]).includes('Recovering the session'));
            expect(recovering).toBe(false);
            expect(gate.fenced).toBe(false);
        } finally {
            addMessage.mockRestore();
        }
    });

    it('keeps recovery refusal handlers installed during writer verification', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        let switchResult: unknown;
        const abortEventsBefore: number[] = [];
        let captured = false;
        harness.disconnectImpl = async () => {
            if (captured) return;
            captured = true;
            switchResult = await (rpcHandlers.get('switch') as (p: unknown) => Promise<unknown>)({}).then(() => 'ok', (error: unknown) => error);
            abortEventsBefore.push(sessionEvents.length);
            await rpcHandlers.get('abort')!({});
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        const result = await opencodeRemoteLauncher(session as never);
        expect(switchResult).toBeInstanceOf(Error);
        expect(String((switchResult as Error).message)).toMatch(/recover|refus|fenc/i);
        expect(sessionEvents.slice(abortEventsBefore[0] ?? 0).some(event => String(event.message ?? '').includes('Recovery continues'))).toBe(true);
        expect(result).toBe('exit');
    });

    it('stops post-entry setup after a loss and keeps recovery abort handler', async () => {
        harness.recoverChildExit = true;
        harness.detectedVersion = 'v2';
        harness.detectedRelease = '2.3.2';
        harness.discoverV2Rest = true;
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.servePid = process.pid;
        const gate = new OpenCodeRuntimeGate();
        const emitSessionReady = vi.fn();
        const { session, rpcHandlers, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session.client, { emitSessionReady });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let recoveryAbortPreserved = false;
        const { discoverOpencodeV2RestPort } = await import('./utils/opencodeBackend');
        vi.mocked(discoverOpencodeV2RestPort).mockImplementation(async () => {
            if (loads === 1) {
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            }
            return harness.discoveredPort;
        });
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects++;
            if (disconnects === 1) {
                const before = sessionEvents.length;
                await rpcHandlers.get('abort')!({});
                recoveryAbortPreserved = sessionEvents.slice(before).some(event => String(event.message ?? '').includes('Recovery continues'));
            }
        };
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            if (part && 'text' in part && String(part.text).includes('first')) {
                // no-op, first prompt should not happen because loss was in setup
            }
            session.queue.close();
        };
        try {
            await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
            expect(emitSessionReady).toHaveBeenCalledTimes(1);
            expect(recoveryAbortPreserved).toBe(true);
        } finally {
            vi.mocked(discoverOpencodeV2RestPort).mockImplementation(async (opts: any) => {
                harness.v2DiscoveryCalls.push({ beforeSnapshot: opts.beforeSnapshot, ownerPids: opts.ownerPids ?? null });
                return harness.discoveredPort;
            });
        }
    });

    it('replaces stale fork and rewind handlers during cleanup', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        const staleFork = vi.fn(async () => ({ ok: true }));
        const staleRewind = vi.fn(async () => ({ ok: true }));
        rpcHandlers.set(RPC_METHODS.ForkConversation, staleFork);
        rpcHandlers.set(RPC_METHODS.RewindConversation, staleRewind);
        let forkResult: unknown;
        let rewindResult: unknown;
        harness.disconnectImpl = async () => {
            forkResult = await (rpcHandlers.get(RPC_METHODS.ForkConversation) as (p: unknown) => Promise<unknown>)({}).then(() => 'ok', (error: unknown) => error);
            rewindResult = await (rpcHandlers.get(RPC_METHODS.RewindConversation) as (p: unknown) => Promise<unknown>)({}).then(() => 'ok', (error: unknown) => error);
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(forkResult).toBeInstanceOf(Error);
        expect(rewindResult).toBeInstanceOf(Error);
        expect(staleFork).not.toHaveBeenCalled();
        expect(staleRewind).not.toHaveBeenCalled();
    });

    it('does not requeue a model RPC batch when child exits during Switch', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        let switchCalled = false;
        harness.setModelImpl = async () => {
            if (!switchCalled) return;
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            throw new Error('ACP transport closed');
        };
        let prompted = 0;
        harness.promptImpl = async () => {
            prompted++;
            if (prompted === 1) {
                // Queue a batch that will trigger model switch, then request Switch.
                session.queue.push('held', { ...createMode(), model: 'opencode/new-model' } as OpencodeMode, 'two');
                switchCalled = true;
                await Promise.resolve(rpcHandlers.get('switch')!({}));
            }
        };
        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('switch');
        expect(prompted).toBe(1);
    });

    it.each([true, false])('ignores a terminal Exit that loses to hub Switch (writer verified: %s)', async (verified) => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        const loadSession = vi.fn(async () => 'native-1');
        harness.loadSessionImpl = loadSession;

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        const originalSetRawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.get('switch')).toBeTypeOf('function'));
            const onExit = inkHarness.lastRenderProps?.onExit;
            expect(onExit).toBeTypeOf('function');
            const switching = rpcHandlers.get('switch')!({});
            await Promise.all([switching, onExit!()]);
            await expect(running).resolves.toBe('switch');

            harness.verifyTerminationResult = verified;
            session.queue.push('first after returning to remote', createMode(), 'first');
            harness.promptImpl = async () => {
                if (harness.promptCount === 1) {
                    harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
                    session.queue.push('next after child loss', createMode(), 'next');
                    session.queue.close();
                }
            };
            await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
            if (verified) {
                expect(loadSession).toHaveBeenCalledTimes(3);
                expect(harness.promptContents[1]?.[0]).toEqual(expect.objectContaining({
                    text: expect.stringContaining('next after child loss')
                }));
                expect(gate.fenced).toBe(false);
            } else {
                expect(loadSession).toHaveBeenCalledTimes(2);
                expect(gate.fenceReason).toContain('OpenCode recovery failed');
                expect(gate.sessionExit.aborted).toBe(false);
            }
        } finally {
            session.queue.close();
            await running;
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', originalSetRawMode);
            else Reflect.deleteProperty(process.stdin, 'setRawMode');
        }
    });

    it('recovers after terminal Exit was refused during a rewind', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        const loadSession = vi.fn(async () => 'native-1');
        harness.loadSessionImpl = loadSession;
        harness.promptImpl = async () => { session.queue.close(); };

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        const originalSetRawMode = Object.getOwnPropertyDescriptor(process.stdin, 'setRawMode');
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rpcHandlers.get('switch')).toBeTypeOf('function'));
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onExit).toBeTypeOf('function'));
            gate.reserve();
            try {
                await expect(inkHarness.lastRenderProps!.onExit!()).rejects.toThrow('OpenCode rewind is pending reconciliation');
            } finally {
                gate.release();
            }

            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            session.queue.push('after-refused-exit', createMode(), 'next');
            await vi.waitFor(() => expect(loadSession).toHaveBeenCalledTimes(2));
            await expect(running).resolves.toBe('exit');
            expect(harness.promptCount).toBe(1);
            expect(harness.promptContents[0]?.[0]).toEqual(expect.objectContaining({
                text: expect.stringContaining('after-refused-exit')
            }));
        } finally {
            session.queue.close();
            await running;
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', originalSetRawMode);
            else Reflect.deleteProperty(process.stdin, 'setRawMode');
        }
    });

    it('UI Exit aborts replacement startup wait', async () => {
        const gate = enableRecovery();
        const { session, rpcHandlers } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseLoad!: () => void;
        const loadHeld = new Promise<void>(resolve => { releaseLoad = resolve; });
        harness.loadSessionImpl = async () => {
            loads++;
            if (loads === 1) return 'native-1';
            await loadHeld;
            return 'native-1';
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(loads).toBe(2));
            await rpcHandlers.get('abort')!({});
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onExit).toBeTypeOf('function'));
            await inkHarness.lastRenderProps!.onExit!();
            releaseLoad();
            await expect(running).resolves.toMatch(/exit|switch/);
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) {
                Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            } else {
                delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
            }
        }
    });

    it('ends the session cleanly when terminal Exit lands during the initial ACP startup', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([], { keepOpen: true });
        // A fresh remote launch has no native id yet, so the startup waits for
        // session/new before the launcher owns any native conversation.
        Object.assign(session, { sessionId: null, runtimeGate: gate });
        let resolveNewSession: ((id: string) => void) | null = null;
        harness.newSessionImpl = () => new Promise<string>((resolve) => { resolveNewSession = resolve; });

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(resolveNewSession).toBeTypeOf('function'));
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onExit).toBeTypeOf('function'));

            await inkHarness.lastRenderProps!.onExit!();
            resolveNewSession!('native-1');

            // A deliberate terminal exit is not a crash: the launcher ends the
            // remote mode instead of throwing into runOpencode's crash path.
            await expect(running).resolves.toBe('exit');
        } finally {
            session.queue.close();
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) {
                Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            } else {
                delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
            }
        }
    });

    it('requeues prompt when loss happens before first transport write', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode(), localId: 'one' }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            session.queue.close();
        };
        let lossInjected = false;
        harness.beforePromptShouldSend = () => {
            if (lossInjected) return;
            lossInjected = true;
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(texts.some(t => t.includes('first'))).toBe(true);
    });

    it('acknowledges /compact at dequeue and does not replay it after child loss in setup', async () => {
        const gate = enableRecovery();
        harness.discoverV2Rest = true;
        harness.discoveredPort = 41234;
        harness.discoveredPassword = 'fixture-password';
        harness.sessionModelsMetadata = { currentModelId: 'ollama/current', availableModels: [] };
        const { session, emitMessagesConsumedCalls } = createSessionStub([
            { message: '', mode: createCompactMode('ollama/switched'), localId: 'compact-1' }
        ], { keepOpen: true });
        session.queue.onBatchConsumed = localIds => session.client.emitMessagesConsumed(localIds);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let rejectModel!: (error: Error) => void;
        harness.setModelImpl = () => new Promise<void>((_, reject) => { rejectModel = reject; });
        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(rejectModel).toBeTypeOf('function'));
            expect(emitMessagesConsumedCalls).toEqual([{ localIds: ['compact-1'], options: undefined }]);
            const error = new Error('ACP process exited');
            harness.exitListener?.(error, { childProcessExited: true });
            harness.setModelImpl = async () => {};
            rejectModel(error);

            await vi.waitFor(() => expect(loads).toBe(2));
            session.queue.push('after-recovery', createMode(), 'prompt-1');
            await vi.waitFor(() => expect(harness.promptCount).toBe(1));
            expect(compactHarness.v2Calls).toEqual([]);
            expect(emitMessagesConsumedCalls.filter(call => call.localIds.includes('compact-1'))).toHaveLength(1);
        } finally {
            rejectModel?.(new Error('test ended'));
            session.queue.close();
            await running;
        }
    });

    it('preserves selected model and reasoning effort when /compact loses its child during setup', async () => {
        // Case 1: child dies while /compact is applying a newly selected model.
        {
            const gate = enableRecovery();
            harness.discoverV2Rest = true;
            harness.discoveredPort = 41234;
            harness.discoveredPassword = 'fixture-password';
            harness.sessionModelsMetadata = { currentModelId: 'ollama/current', availableModels: [] };
            const { session, sessionEvents } = createSessionStub([], { keepOpen: true });
            session.setModel('ollama/current');
            Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
            const modelRollbacks: Array<string | null> = [];
            const setModelCalls: string[] = [];
            let loads = 0;
            harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
            let modelCalls = 0;
            harness.setModelImpl = async (_sessionId, modelId) => {
                modelCalls++;
                setModelCalls.push(modelId);
                if (modelCalls === 1) {
                    const error = new Error('ACP process exited');
                    harness.exitListener?.(error, { childProcessExited: true });
                    throw error;
                }
            };

            let ready = false;
            const running = opencodeRemoteLauncher(session as never, {
                onModelRollback: (model) => modelRollbacks.push(model),
                onCompactAvailabilityChange: (supported) => { if (supported) ready = true; }
            });
            try {
                await vi.waitFor(() => expect(ready).toBe(true));
                session.setModel('ollama/switched');
                session.queue.pushIsolated('', createCompactMode('ollama/switched'), 'compact-model');

                await vi.waitFor(() => expect(loads).toBe(2));
                session.queue.push('after-model-recovery', createMode(session.model ?? undefined), 'prompt-model');
                await vi.waitFor(() => expect(harness.promptCount).toBe(1));

                expect(modelRollbacks).toEqual([]);
                expect(session.model).toBe('ollama/switched');
                expect(setModelCalls).toEqual(['ollama/switched', 'ollama/switched']);
                expect(sessionEvents.some(event => String(event.message ?? '').includes('Failed to switch model'))).toBe(false);
                expect(compactHarness.v2Calls).toEqual([]);
            } finally {
                session.queue.close();
                await running;
            }
        }

        // Case 2: child dies while /compact is applying a newly selected reasoning effort.
        {
            const gate = enableRecovery();
            harness.discoverV2Rest = true;
            harness.discoveredPort = 41234;
            harness.discoveredPassword = 'fixture-password';
            harness.sessionModelsMetadata = { currentModelId: 'ollama/current', availableModels: [] };
            harness.thoughtLevelOption = {
                id: 'effort',
                currentValue: 'low',
                options: [
                    { value: 'low', name: 'Low' },
                    { value: 'high', name: 'High' }
                ]
            };
            const { session, sessionEvents, setModelReasoningEffort } = createSessionStub([], { keepOpen: true });
            session.setModel('ollama/current');
            let selectedEffort: string | null = 'low';
            Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
            const effortRollbacks: Array<string | null> = [];
            const effortCalls: string[] = [];
            let loads = 0;
            harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
            harness.setModelImpl = null;
            let configCalls = 0;
            harness.setConfigOptionImpl = async (_sessionId, _configId, value) => {
                configCalls++;
                effortCalls.push(value);
                if (configCalls === 1) {
                    const error = new Error('ACP process exited');
                    harness.exitListener?.(error, { childProcessExited: true });
                    throw error;
                }
            };

            let ready = false;
            const running = opencodeRemoteLauncher(session as never, {
                onReasoningEffortRollback: (effort) => {
                    effortRollbacks.push(effort);
                    selectedEffort = effort;
                },
                onCompactAvailabilityChange: (supported) => { if (supported) ready = true; }
            });
            try {
                await vi.waitFor(() => expect(ready).toBe(true));
                selectedEffort = 'high';
                session.queue.pushIsolated('', { ...createCompactMode('ollama/current'), modelReasoningEffort: selectedEffort }, 'compact-effort');

                await vi.waitFor(() => expect(loads).toBe(2));
                session.queue.push('after-effort-recovery', createModeWithEffort('ollama/current', selectedEffort), 'prompt-effort');
                await vi.waitFor(() => expect(harness.promptCount).toBe(2));

                expect(effortRollbacks).toEqual([]);
                expect(setModelReasoningEffort).not.toHaveBeenCalled();
                expect(selectedEffort).toBe('high');
                expect(effortCalls).toEqual(['high', 'high']);
                expect(sessionEvents.some(event => String(event.message ?? '').includes('Failed to switch reasoning effort'))).toBe(false);
                expect(compactHarness.v2Calls).toEqual([]);
            } finally {
                session.queue.close();
                await running;
            }
        }
    });

    it('fences when verification throws instead of crash-archiving', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.disconnectImpl = async () => { throw new Error('kill failed'); };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('terminal Exit during old-writer verification creates no replacement', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let releaseDisconnect!: () => void;
        const disconnectHeld = new Promise<void>(resolve => { releaseDisconnect = resolve; });
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects += 1;
            if (disconnects === 1) await disconnectHeld;
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(disconnects).toBe(1));
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onExit).toBeTypeOf('function'));
            await inkHarness.lastRenderProps!.onExit!();
            releaseDisconnect();
            await expect(running).resolves.toBe('exit');
            expect(loads).toBe(1);
            expect(harness.createBackendArgs).toHaveLength(1);
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            else delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
        }
    });

    it('terminal Exit while a replacement is loading ends after verified teardown', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseReplacementLoad!: () => void;
        const replacementLoadHeld = new Promise<void>(resolve => { releaseReplacementLoad = resolve; });
        harness.loadSessionImpl = async () => {
            loads += 1;
            if (loads === 2) await replacementLoadHeld;
            return 'native-1';
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(loads).toBe(2));
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onExit).toBeTypeOf('function'));
            await inkHarness.lastRenderProps!.onExit!();
            releaseReplacementLoad();
            await expect(running).resolves.toBe('exit');
            const replacementBackend = harness.createdBackends[1];
            expect(replacementBackend?.disconnect).toHaveBeenCalledWith(expect.objectContaining({ verifyTermination: true }));
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            else delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
        }
    });

    it('terminal Switch during recovery is refused and shows the reason', async () => {
        const gate = enableRecovery();
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let releaseReplacementLoad!: () => void;
        const replacementLoadHeld = new Promise<void>(resolve => { releaseReplacementLoad = resolve; });
        harness.loadSessionImpl = async () => {
            loads += 1;
            if (loads === 2) await replacementLoadHeld;
            return 'native-1';
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            await vi.waitFor(() => expect(loads).toBe(2));
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onSwitchToLocal).toBeTypeOf('function'));
            await expect(inkHarness.lastRenderProps!.onSwitchToLocal!()).rejects.toThrow(/OpenCode is recovering/);
            releaseReplacementLoad();
            session.queue.close();
            await running;
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            else delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
        }
    });

    it('a rejecting disconnect after a terminal Switch is not reported as a switch', async () => {
        const { session } = createSessionStub([{ message: 'first', mode: createMode() }], { keepOpen: true });
        harness.promptImpl = async () => { session.queue.close(); };
        harness.disconnectImpl = async () => { throw new Error('disconnect failed'); };

        const originalStdoutIsTTY = process.stdout.isTTY;
        const originalStdinIsTTY = process.stdin.isTTY;
        Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
        Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
        const originalSetRawMode = (process.stdin as unknown as { setRawMode?: (mode: boolean) => void }).setRawMode;
        Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: vi.fn() });
        try {
            const running = opencodeRemoteLauncher(session as never);
            const rejection = expect(running).rejects.toThrow('disconnect failed');
            await vi.waitFor(() => expect(inkHarness.lastRenderProps?.onSwitchToLocal).toBeTypeOf('function'));
            await inkHarness.lastRenderProps!.onSwitchToLocal!();
            await rejection;
        } finally {
            Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: originalStdoutIsTTY });
            Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: originalStdinIsTTY });
            if (originalSetRawMode) Object.defineProperty(process.stdin, 'setRawMode', { configurable: true, value: originalSetRawMode });
            else delete (process.stdin as unknown as { setRawMode?: unknown }).setRawMode;
        }
    });

    it('a rejected verified disconnect in the incomplete replacement capture branch fences', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects += 1;
            if (disconnects === 1) {
                harness.hasWriterCapture = false;
                return;
            }
            throw new Error('verify failed');
        };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
    });

    it('refuses queued /clear and /compact behind an active prompt when recovery starts and keeps ordinary prompts', async () => {
        const gate = enableRecovery();
        const { session, sentAgentMessages, emitMessagesConsumedCalls } = createSessionStub([
            { message: 'first', mode: createMode(), localId: 'prompt-1' }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        const loaded: string[] = [];
        harness.loadSessionImpl = async () => { loaded.push('native-1'); return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const onClearRequested = vi.fn(async () => {});
        const onClearCleanupComplete = vi.fn(async () => {});
        const onRecoveryClearLatchRelease = vi.fn();
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                session.queue.pushIsolated('', createClearMode(), 'queued-clear');
                session.queue.pushIsolated('', createCompactMode(), 'queued-compact');
                session.queue.push('after-controls', createMode(), 'prompt-2');
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            } else {
                session.queue.close();
            }
        };

        await expect(opencodeRemoteLauncher(session as never, {
            onClearRequested,
            onClearCleanupComplete,
            onRecoveryClearLatchRelease
        })).resolves.toBe('exit');
        expect(loaded).toHaveLength(2);
        expect(onClearRequested).not.toHaveBeenCalled();
        expect(onClearCleanupComplete).not.toHaveBeenCalled();
        expect(compactHarness.v2Calls).toEqual([]);
        expect(onRecoveryClearLatchRelease).toHaveBeenCalledTimes(1);
        expect(emitMessagesConsumedCalls).toContainEqual({
            localIds: ['queued-clear', 'queued-compact'],
            options: { clearQueuedThinkingGrace: true }
        });
        expect(sentAgentMessages).toContainEqual(expect.objectContaining({
            type: 'message',
            message: expect.stringContaining('OpenCode is recovering')
        }));
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain('after-controls');
    });

    it('keeps Switch refused and recovery Stop active while replacement entry reconciliation is retrying', async () => {
        const gate = enableRecovery();
        harness.clientMetadata = { path: '/tmp/hapi-opencode-test', host: 'fixture', opencodeSessionId: 'native-1' };
        const { session, rpcHandlers, sessionEvents } = createSessionStub([
            { message: 'first', mode: createMode(), localId: 'prompt-1' }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        let replacementSetupDone = false;
        let allowReplacementMetadata = false;
        let replacementReads = 0;
        Object.assign(session.client, {
            isActive: () => true,
            readRewindMetadata: async () => {
                if (loads >= 2 || harness.createBackendArgs.length >= 2) {
                    replacementReads += 1;
                    if (!allowReplacementMetadata) return null;
                }
                return { metadata: { ...harness.clientMetadata, opencodeSessionId: 'native-1' }, version: 1 };
            },
            emitSessionReady: () => {
                if (loads >= 2) replacementSetupDone = true;
            }
        });
        harness.loadSessionImpl = async () => { loads += 1; return 'native-1'; };
        harness.newSessionImpl = async () => { throw new Error('must not start a fresh native session'); };
        const texts: string[] = [];
        harness.promptImpl = async () => {
            const part = harness.promptContents.at(-1)?.[0];
            texts.push(part && 'text' in part ? String(part.text) : '');
            if (texts.length === 1) {
                session.queue.push('after-entry-retry', createMode(), 'prompt-2');
                harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            }
        };

        const running = opencodeRemoteLauncher(session as never);
        try {
            await vi.waitFor(() => expect(loads).toBe(2));
            await vi.waitFor(() => expect(replacementSetupDone).toBe(true));
            await vi.waitFor(() => expect(replacementReads).toBeGreaterThanOrEqual(1));
            // Give runMainLoop time to finish setup past line 1378 and park on waitUntilOpen.
            await new Promise(resolve => setTimeout(resolve, 20));

            expect(gate.isBlocked()).toBe(true);
            expect(gate.recoveryPending).toBe(true);
            await expect(rpcHandlers.get('switch')!({})).rejects.toThrow(/OpenCode is recovering/);

            const beforeAbortEvents = sessionEvents.length;
            await rpcHandlers.get('abort')!({});
            expect(sessionEvents.slice(beforeAbortEvents).some(event =>
                String(event.message ?? '').includes('Recovery continues')
            )).toBe(true);
            expect(session.queue.size()).toBe(1);

            allowReplacementMetadata = true;
            await vi.waitFor(() => expect(gate.recoveryPending).toBe(false), { timeout: 5_000 });
            await vi.waitFor(() => expect(texts).toHaveLength(2), { timeout: 5_000 });
            expect(texts[1]).toContain('after-entry-retry');

            await rpcHandlers.get('switch')!({});
            await expect(running).resolves.toBe('switch');
        } finally {
            allowReplacementMetadata = true;
            session.queue.close();
            await running.catch(() => {});
        }
    });

    it('settles an unwritten prompt dequeued on an allowance-exhausted generation that dies and fences', async () => {
        const gate = enableRecovery();
        gate.consumeRestartAllowance();
        harness.verifyTerminationResult = false;
        harness.thoughtLevelOption = {
            id: 'effort',
            currentValue: 'low',
            options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
        };
        const { session, sentAgentMessages, emitMessagesConsumedCalls } = createSessionStub([
            { message: 'held-on-gen1', mode: createModeWithEffort(undefined, 'high'), localId: 'unwritten-gen1' }
        ], { keepOpen: true });
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        harness.loadSessionImpl = async () => 'native-1';
        harness.setConfigOptionImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
            throw new Error('ACP transport closed');
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(gate.fenced).toBe(true);
        expect(session.queue.size()).toBe(0);
        expect(emitMessagesConsumedCalls).toContainEqual({
            localIds: ['unwritten-gen1'],
            options: { clearQueuedThinkingGrace: true }
        });
        expect(sentAgentMessages).toContainEqual(expect.objectContaining({
            type: 'message',
            message: gate.fenceReason
        }));
    });

    it('fences without calling loadSession when an eligible probe is followed by an ineligible replacement ACP version', async () => {
        const gate = enableRecovery();
        const { session, sessionEvents } = createSessionStub([{ message: 'first', mode: createMode() }]);
        Object.assign(session, { sessionId: 'native-1', runtimeGate: gate });
        let loads = 0;
        harness.loadSessionImpl = async () => { loads++; return 'native-1'; };
        harness.promptImpl = async () => {
            harness.exitListener?.(new Error('ACP process exited'), { childProcessExited: true });
        };
        let disconnects = 0;
        harness.disconnectImpl = async () => {
            disconnects++;
            if (disconnects === 1) {
                // The version probe still reports 2.3.2, but the spawned ACP process
                // resolves to an unsupported release after an upgrade in between.
                harness.backendAgentVersion = '2.4.0';
            }
        };

        await expect(opencodeRemoteLauncher(session as never)).resolves.toBe('exit');
        expect(loads).toBe(1);
        expect(gate.fenced).toBe(true);
        expect(gate.fenceReason).toContain('OpenCode release is no longer eligible for verified recovery');
        expect(sessionEvents.some(event => String(event.message ?? '').includes('OpenCode recovery failed'))).toBe(true);
        const replacementDisconnect = harness.createdBackends[1]?.disconnect as ReturnType<typeof vi.fn> | undefined;
        expect(replacementDisconnect).toHaveBeenCalledWith(expect.objectContaining({ verifyTermination: true }));
    });
});
