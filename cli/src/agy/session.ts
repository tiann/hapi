import { withNativeSessionId } from '@hapi/protocol';
import { ApiClient, ApiSessionClient } from '@/lib';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { AgentSessionBase } from '@/agent/sessionBase';
import type { AgyMode, PermissionMode } from './types';
import type { LocalLaunchExitReason } from '@/agent/localLaunchPolicy';
import type { SessionEffort, SessionModel } from '@/api/types';

type LocalLaunchFailure = {
    message: string;
    exitReason: LocalLaunchExitReason;
};

/**
 * The remote launchers acknowledge a queued message once delivery is confirmed
 * (or once `session/prompt` is dispatched over ACP), so the queue does not
 * acknowledge on dequeue.
 */
export class AgySession extends AgentSessionBase<AgyMode> {
    readonly startedBy: 'runner' | 'terminal';
    localLaunchFailure: LocalLaunchFailure | null = null;
    /** Set by runAgy: adopts the model `agy acp` reports when none was requested. */
    adoptReportedModel: (modelId: string) => void = () => {};

    constructor(opts: {
        api: ApiClient;
        client: ApiSessionClient;
        path: string;
        logPath: string;
        sessionId: string | null;
        messageQueue: MessageQueue2<AgyMode>;
        onModeChange: (mode: 'local' | 'remote') => void;
        mode?: 'local' | 'remote';
        startedBy: 'runner' | 'terminal';
        permissionMode?: PermissionMode;
        model?: SessionModel;
        effort?: SessionEffort;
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
            sessionLabel: 'AgySession',
            sessionIdLabel: 'Antigravity',
            applySessionIdToMetadata: (metadata, sessionId, extras) => ({
                ...withNativeSessionId(metadata, 'agy', sessionId),
                ...extras
            }),
            permissionMode: opts.permissionMode,
            model: opts.model,
            effort: opts.effort,
            acknowledgeMessagesOnDequeue: false
        });

        this.startedBy = opts.startedBy;
        this.permissionMode = opts.permissionMode;
        this.model = opts.model;
        this.effort = opts.effort;
    }

    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode;
    };

    setModel = (model: SessionModel): void => {
        this.model = model;
    };

    setEffort = (effort: SessionEffort): void => {
        this.effort = effort;
    };

    /** Operator mode change. The ACP launcher replaces this to switch agy while no turn runs. */
    applyPermissionMode = async (mode: PermissionMode): Promise<void> => {
        this.setPermissionMode(mode);
    };

    /** Set by runAgy: reacts to the modes a fresh or replacement ACP session advertised. */
    onAgyModesReported: (modes: readonly string[]) => void = () => {};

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
