import { MessageQueue2 } from '@/utils/MessageQueue2';
import { logger } from '@/ui/logger';
import { runLocalRemoteSession } from '@/agent/loopBase';
import { ZcodeSession } from './session';
import { zcodeRemoteLauncher } from './zcodeRemoteLauncher';
import { ApiClient, ApiSessionClient } from '@/lib';
import type { ZcodeMode, PermissionMode } from './types';

interface ZcodeLoopOptions {
    path: string;
    startingMode?: 'local' | 'remote';
    startedBy?: 'runner' | 'terminal';
    onModeChange: (mode: 'local' | 'remote') => void;
    messageQueue: MessageQueue2<ZcodeMode>;
    session: ApiSessionClient;
    api: ApiClient;
    permissionMode?: PermissionMode;
    model?: string;
    resumeSessionId?: string;
    onSessionReady?: (session: ZcodeSession) => void;
}

export async function zcodeLoop(opts: ZcodeLoopOptions): Promise<void> {
    const logPath = logger.getLogPath();
    const startedBy = opts.startedBy ?? 'terminal';
    const startingMode = opts.startingMode ?? 'remote';
    // v1 is remote-only: the session always lives in remote mode.
    const sessionMode: 'local' | 'remote' = 'remote';

    const session = new ZcodeSession({
        api: opts.api,
        client: opts.session,
        path: opts.path,
        sessionId: opts.resumeSessionId ?? null,
        logPath,
        messageQueue: opts.messageQueue,
        onModeChange: opts.onModeChange,
        mode: sessionMode,
        startedBy,
        permissionMode: opts.permissionMode,
        model: opts.model,
    });

    if (opts.resumeSessionId) {
        session.onSessionFound(opts.resumeSessionId);
    }

    await runLocalRemoteSession({
        session,
        startingMode,
        logTag: 'zcode-loop',
        runLocal: async () => {
            // Local TUI handoff lands in P5; until then a switch-to-local
            // request bounces straight back to remote.
            logger.debug('[zcode-loop] Local mode not supported yet; switching to remote');
            return 'switch';
        },
        runRemote: (instance) => zcodeRemoteLauncher(instance, { model: opts.model }),
        onSessionReady: opts.onSessionReady,
    });
}