import type { OpencodeSteerCancelHandler } from './utils/opencodeV2Steer';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { logger } from '@/ui/logger';
import { runLocalRemoteSession } from '@/agent/loopBase';
import { OpencodeSession } from './session';
import { opencodeRemoteLauncher } from './opencodeRemoteLauncher';
import { ApiClient, ApiSessionClient } from '@/lib';
import type { OpencodeMode, PermissionMode } from './types';
import type { OpencodeHookServer } from './utils/startOpencodeHookServer';
import type { OpenCodeRuntimeGate } from './rewind';

interface OpencodeLoopOptions {
    runtimeGate?: OpenCodeRuntimeGate;
    path: string;
    startingMode?: 'local' | 'remote';
    startedBy?: 'runner' | 'terminal';
    onModeChange: (mode: 'local' | 'remote') => void;
    messageQueue: MessageQueue2<OpencodeMode>;
    session: ApiSessionClient;
    api: ApiClient;
    permissionMode?: PermissionMode;
    model?: string;
    modelReasoningEffort?: string | null;
    resumeSessionId?: string;
    hookServer: OpencodeHookServer;
    hookUrl: string;
    onSessionReady?: (session: OpencodeSession) => void;
    onModelRollback?: (model: string | null) => void;
    onReasoningEffortRollback?: (effort: string | null) => void;
    onSteerCancelHandlerChange?: (handler: OpencodeSteerCancelHandler | null) => void;
    onCompactAvailabilityChange?: (available: boolean) => void;
    onClearRequested?: () => Promise<void>;
    onClearCleanupComplete?: () => Promise<void>;
    onClearCleanupFailed?: () => Promise<void>;
    // LocalIds of hub rows accepted but not yet enqueued; a failed replacement
    // holds them for Retry alongside the queued rows.
    getPreparingLocalIds?: () => string[];
    onDeliveryUnknownHold?: () => void;
    // Consumes (delete-and-return) whether the given localId was cancelled
    // after already being dequeued — needed because a queued /compact can
    // still be running (its REST call can take minutes) by the time a
    // cancel arrives, well past the point `messageQueue.cancelByLocalId`
    // can do anything about it.
    isLocalIdCancelled?: (localId: string) => boolean;
}

export async function opencodeLoop(opts: OpencodeLoopOptions): Promise<void> {
    const logPath = logger.getLogPath();
    const startedBy = opts.startedBy ?? 'terminal';
    const startingMode = opts.startingMode ?? 'local';

    const session = new OpencodeSession({
        api: opts.api,
        client: opts.session,
        path: opts.path,
        sessionId: opts.resumeSessionId ?? null,
        logPath,
        messageQueue: opts.messageQueue,
        onModeChange: opts.onModeChange,
        mode: startingMode,
        startedBy,
        startingMode,
        permissionMode: opts.permissionMode ?? 'default',
        modelReasoningEffort: opts.modelReasoningEffort,
        runtimeGate: opts.runtimeGate
    });

    if (opts.resumeSessionId && startingMode === 'local') {
        session.onSessionFound(opts.resumeSessionId);
    }

    await runLocalRemoteSession({
        session,
        startingMode: opts.startingMode,
        logTag: 'opencode-loop',
        // /compact only exists in remote mode (it needs the ACP backend +
        // internal HTTP baseUrl that only opencodeRemoteLauncher owns).
        // Availability is reset to false as part of *leaving* remote mode,
        // not on *entering* local mode — see OpencodeRemoteLauncher's
        // onLeavingRemote() override — so it's already false by the time
        // runLocal below ever runs; no reset needed here. That decoupling is
        // deliberate: resetting on local-entry left a window between "a
        // switch/exit was requested" and "the next runLocal() call actually
        // happened" where availability was still stale-true, which a
        // PR-review round found could let a /compact queued in that window
        // run anyway once local mode bounced straight back to remote to
        // drain a non-empty queue.
        runLocal: async (instance) => {
            const { opencodeLocalLauncher } = await import('./opencodeLocalLauncher');
            return opencodeLocalLauncher(instance, { hookServer: opts.hookServer, hookUrl: opts.hookUrl });
        },
        runRemote: async (instance) => {
            const remoteOptions = {
                onModelRollback: opts.onModelRollback,
                onReasoningEffortRollback: opts.onReasoningEffortRollback,
                onCompactAvailabilityChange: opts.onCompactAvailabilityChange,
                onSteerCancelHandlerChange: opts.onSteerCancelHandlerChange,
                isLocalIdCancelled: opts.isLocalIdCancelled,
                onClearRequested: opts.onClearRequested,
                onClearCleanupComplete: opts.onClearCleanupComplete,
                onClearCleanupFailed: opts.onClearCleanupFailed,
                getPreparingLocalIds: opts.getPreparingLocalIds,
                onDeliveryUnknownHold: opts.onDeliveryUnknownHold
            };
            let reason = await opencodeRemoteLauncher(instance, remoteOptions);
            while (reason === 'replace') {
                // The exited launcher settled and its row settlement has not
                // been overturned by a Stop or teardown reset since.
                if (!instance.sessionId || !instance.queue.isClosed()) return 'exit';
                // Reopen rather than reset: rows queued behind the interrupted
                // turn — including an isolated /clear — must reach the
                // successor's dequeue loop in their original order.
                instance.queue.reopen();
                reason = await opencodeRemoteLauncher(instance, {
                    ...remoteOptions,
                    resumeNativeSessionId: instance.sessionId
                });
            }
            return reason;
        },
        onSessionReady: opts.onSessionReady
    });
}
