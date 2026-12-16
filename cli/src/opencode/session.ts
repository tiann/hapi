import { withNativeSessionId } from '@hapi/protocol';
import { ApiClient, ApiSessionClient } from '@/lib';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { AgentSessionBase } from '@/agent/sessionBase';
import type { OpencodeHookEvent, OpencodeMode, PermissionMode } from './types';
import type { LocalLaunchExitReason } from '@/agent/localLaunchPolicy';
import type { LocalHistoryPublisher } from './localHistory';
import { OpenCodeRuntimeBlockedError, OpenCodeRuntimeGate } from './rewind';

type LocalLaunchFailure = {
    message: string;
    exitReason: LocalLaunchExitReason;
};

export class OpencodeSession extends AgentSessionBase<OpencodeMode> {
    readonly startedBy: 'runner' | 'terminal';
    readonly startingMode: 'local' | 'remote';
    localLaunchFailure: LocalLaunchFailure | null = null;
    localHistoryPublisher: LocalHistoryPublisher | null = null;
    interruptedHistoryId?: string;
    /** Durable inbox identities whose old REST endpoint disappeared before settlement. */
    interruptedSteers = new Map<string, { sessionId: string; inputId: string; admissionKnown: boolean }>();
    readonly runtimeGate: OpenCodeRuntimeGate;
    private dequeueRelease: (() => void) | undefined;
    takeDequeuedRuntimeRelease(): (() => void) | undefined {
        const release = this.dequeueRelease; this.dequeueRelease = undefined; return release;
    }

    private hookEventHandlers: Array<(event: OpencodeHookEvent) => void> = [];

    constructor(opts: {
        api: ApiClient;
        client: ApiSessionClient;
        path: string;
        logPath: string;
        sessionId: string | null;
        messageQueue: MessageQueue2<OpencodeMode>;
        onModeChange: (mode: 'local' | 'remote') => void;
        mode?: 'local' | 'remote';
        startedBy: 'runner' | 'terminal';
        startingMode: 'local' | 'remote';
        permissionMode?: PermissionMode;
        modelReasoningEffort?: string | null;
        runtimeGate?: OpenCodeRuntimeGate;
    }) {
        super({
            api: opts.api,
            client: opts.client,
            path: opts.path,
            logPath: opts.logPath,
            sessionId: opts.sessionId,
            messageQueue: opts.messageQueue,
            onModeChange: opts.onModeChange,
            mode: opts.mode,
            sessionLabel: 'OpencodeSession',
            sessionIdLabel: 'OpenCode',
            applySessionIdToMetadata: (metadata, sessionId) => withNativeSessionId(metadata, 'opencode', sessionId),
            permissionMode: opts.permissionMode,
            modelReasoningEffort: opts.modelReasoningEffort
        });

        this.startedBy = opts.startedBy;
        this.runtimeGate = opts.runtimeGate ?? new OpenCodeRuntimeGate();
        this.queue.beforeDequeue = () => {
            // A plain Stop preserves queued input: refuse to shift+ACK a batch
            // while a cancellation drain is in flight, so the launcher re-loops
            // (its cancellation-idle fence parks it) and dequeues after the
            // Stop settles instead of dropping an ACKed batch on its
            // aborted-continue.
            if (this.runtimeGate.hasCancellationActivity()) throw new OpenCodeRuntimeBlockedError();
            // An aborted collectBatch (an onBatchConsumed throw) leaves the
            // previous admission unreleased and the launcher never reaches
            // takeDequeuedRuntimeRelease: take it before acquiring the next.
            this.dequeueRelease?.();
            this.dequeueRelease = this.runtimeGate.enterRuntime();
        };
        this.startingMode = opts.startingMode;
        this.permissionMode = opts.permissionMode;
        this.modelReasoningEffort = opts.modelReasoningEffort;
    }

    addHookEventHandler(cb: (event: OpencodeHookEvent) => void): void {
        this.hookEventHandlers.push(cb);
    }

    removeHookEventHandler(cb: (event: OpencodeHookEvent) => void): void {
        const index = this.hookEventHandlers.indexOf(cb);
        if (index !== -1) {
            this.hookEventHandlers.splice(index, 1);
        }
    }

    emitHookEvent(event: OpencodeHookEvent): void {
        for (const handler of this.hookEventHandlers) {
            handler(event);
        }
    }

    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode;
    };

    setModel = (model: string | null): void => {
        this.model = model;
    };

    setModelReasoningEffort = (modelReasoningEffort: string | null): void => {
        this.modelReasoningEffort = modelReasoningEffort;
    };

    recordLocalLaunchFailure = (message: string, exitReason: LocalLaunchExitReason): void => {
        this.localLaunchFailure = { message, exitReason };
    };

    sendAgentMessage = (message: unknown): void => {
        this.client.sendAgentMessage(message);
    };

    sendUserMessage = (text: string): void => {
        this.client.sendUserMessage(text);
    };

    sendSessionEvent = (event: Parameters<ApiSessionClient['sendSessionEvent']>[0]): void => {
        this.client.sendSessionEvent(event);
    };
}
