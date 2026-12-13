import { BaseLocalLauncher } from '@/modules/common/launcher/BaseLocalLauncher';
import { zcodeLocal } from './zcodeLocal';
import type { ZcodeSession } from './session';
import type { PermissionMode } from './types';

/**
 * Local-mode launcher for the ZCode flavor: hands the session to the native
 * `zcode tui` in the current terminal (P5 local↔remote handoff).
 *
 * Mirrors the grok local launcher. ZCode's TUI and the `app-server` remote
 * path share the same persisted session store, so resuming the session id the
 * remote launcher discovered (`session.sessionId`) continues the identical
 * conversation locally; with no id yet (terminal-launched, never run remotely)
 * it falls back to `--continue` (latest session for the cwd). No wire scanner
 * is needed: switching back to remote re-loads the session through app-server.
 *
 * BaseLocalLauncher owns the queue/abort/switch/failure plumbing: a message
 * arriving from the phone (queue) or a Switch/Abort RPC triggers a 'switch'
 * back to remote; a clean TUI exit ends the session.
 */
export async function zcodeLocalLauncher(
    session: ZcodeSession,
): Promise<'switch' | 'exit'> {
    const launcher = new BaseLocalLauncher({
        label: 'zcode-local',
        failureLabel: 'Local ZCode process failed',
        queue: session.queue,
        rpcHandlerManager: session.client.rpcHandlerManager,
        startedBy: session.startedBy,
        startingMode: session.startingMode,
        launch: async (abortSignal) => {
            await zcodeLocal({
                path: session.path,
                sessionId: session.sessionId,
                resume: session.sessionId !== null,
                abort: abortSignal,
                permissionMode: session.getPermissionMode() as PermissionMode | undefined,
            });
        },
        sendFailureMessage: (message) => {
            session.sendSessionEvent({ type: 'message', message });
        },
        recordLocalLaunchFailure: (message, exitReason) => {
            session.recordLocalLaunchFailure(message, exitReason);
        },
    });

    return await launcher.run();
}