import { logger } from '@/ui/logger';
import { loop, type EnhancedMode, type PermissionMode } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import type { AgentState } from '@/api/types';
import type { CursorSession } from './session';
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory';
import { registerLocalHandoffHandler } from '@/agent/localHandoff';
import { createModeChangeHandler, createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle';
import {
    resolveNullableSessionModel,
    resolveSessionConfigPermissionMode
} from '@/agent/sessionConfigRpc';
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter';
import { getInvokedCwd } from '@/utils/invokedCwd';
import { cursorNativeWorktreeMetadata } from './utils/cursorAcpBackend';
import { enqueueCursorUserMessage } from './cursorUserMessageQueue';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { setAutoBridgeTransientModelErrors } from './cursorModelErrorBridgePrefs';
import { startDisplayLinksLoopback } from '@/claude/utils/startHappyServer';

const formatFailureReason = (message: string): string => {
    const maxLength = 200;
    if (message.length <= maxLength) {
        return message;
    }
    return `${message.slice(0, maxLength)}...`;
};

export async function runCursor(opts: {
    startedBy?: 'runner' | 'terminal';
    cursorArgs?: string[];
    cursorWorktree?: boolean | string;
    cursorAddDirs?: readonly string[];
    permissionMode?: PermissionMode;
    resumeSessionId?: string;
    model?: string;
    existingSessionId?: string;
    /** Fresh-spawn reserved hub id from `--hapi-session-id` (create/getOrCreate). */
    reservedSessionId?: string;
    workingDirectory?: string;
}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd();
    const startedBy = opts.startedBy ?? 'terminal';

    logger.debug(`[cursor] Starting with options: startedBy=${startedBy}`);

    const state: AgentState = {
        controlledByUser: false
    };
    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'cursor',
            startedBy,
            workingDirectory
        })
        : await bootstrapSession({
            flavor: 'cursor',
            startedBy,
            workingDirectory,
            agentState: state,
            model: opts.model,
            reservedSessionId: opts.reservedSessionId
        });
    const { api, session } = bootstrap;

    const startingMode: 'local' | 'remote' = startedBy === 'runner' ? 'remote' : 'local';

    setControlledByUser(session, startingMode);

    // Record the Cursor-native worktree in both local and remote modes so a
    // branch from this session resolves its real workspace.
    const worktree = cursorNativeWorktreeMetadata(workingDirectory, opts.cursorWorktree);
    if (worktree) {
        session.updateMetadata((metadata) => ({ ...metadata, worktree }));
    }

    // Session-scoped shell endpoint (survives local↔remote handoffs). MCP stays on HappyServer.
    const displayLinksLoopback = await startDisplayLinksLoopback(session);

    const messageQueue = new MessageQueue2<EnhancedMode>((mode) =>
        hashObject({
            permissionMode: mode.permissionMode,
            model: mode.model
        })
    );

    const sessionWrapperRef: { current: CursorSession | null } = { current: null };

    let currentPermissionMode: PermissionMode = opts.permissionMode ?? 'default';
    let currentModel = opts.model;

    let shuttingDown = false;
    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'cursor',
        stopKeepAlive: () => sessionWrapperRef.current?.stopKeepAlive(),
        onBeforeClose: () => {
            shuttingDown = true;
            return sessionWrapperRef.current?.kill().catch((error) => logger.debug('[cursor] Launcher kill failed', error));
        }
    });

    lifecycle.registerProcessHandlers();
    registerKillSessionHandler(session.rpcHandlerManager, lifecycle, session);
    registerLocalHandoffHandler(session.rpcHandlerManager, lifecycle);

    const syncSessionMode = () => {
        const sessionInstance = sessionWrapperRef.current;
        if (!sessionInstance) {
            return;
        }
        sessionInstance.setPermissionMode(currentPermissionMode);
        sessionInstance.setModel(currentModel);
        sessionInstance.pushKeepAlive();
        logger.debug(`[cursor] Synced session mode: permissionMode=${currentPermissionMode}, model=${currentModel}`);
    };

    session.onUserMessage((message, localId) => {
        const queuedModel = sessionWrapperRef.current?.getModel() ?? currentModel;
        const enhancedMode: EnhancedMode = {
            permissionMode: currentPermissionMode ?? 'default',
            model: queuedModel
        };
        const formattedText = formatMessageWithAttachments(message.content.text, message.content.attachments);
        enqueueCursorUserMessage(messageQueue, formattedText, enhancedMode, localId);
    });

    session.onCancelQueuedMessage((localId) => {
        const removed = messageQueue.cancelByLocalId(localId);
        logger.debug(`[cursor] cancelByLocalId(${localId}): ${removed ? 'removed' : 'not found (best-effort)'}`);
        return removed;
    });
    session.onRetryQueuedMessage((localId) => messageQueue.releaseIndeterminateReservation(localId));

    session.rpcHandlerManager.registerHandler(RPC_METHODS.SetSessionConfig, async (payload: unknown) => {
        if (!payload || typeof payload !== 'object') {
            throw new Error('Invalid session config payload');
        }

        const config = payload as {
            permissionMode?: unknown;
            model?: unknown;
            modelReasoningEffort?: unknown;
            autoBridgeTransientModelErrors?: unknown;
        };
        const applied: {
            permissionMode?: PermissionMode;
            model?: string | null;
            autoBridgeTransientModelErrors?: boolean;
        } = {};

        if (config.modelReasoningEffort !== undefined) {
            throw new Error('Invalid model reasoning effort');
        }

        if (config.autoBridgeTransientModelErrors !== undefined) {
            const enabled = config.autoBridgeTransientModelErrors === true;
            setAutoBridgeTransientModelErrors(enabled);
            applied.autoBridgeTransientModelErrors = enabled;
        }

        const nextPermissionMode = config.permissionMode !== undefined
            ? resolveSessionConfigPermissionMode<PermissionMode>(config.permissionMode, 'cursor')
            : undefined;

        if (config.model !== undefined) {
            const requestedModel = resolveNullableSessionModel(config.model);
            const sessionInstance = sessionWrapperRef.current;
            if (!sessionInstance?.canApplyModelConfig()) {
                throw new Error('Cursor ACP session is not ready to apply model changes');
            }

            const appliedModel = await sessionInstance.applyModelConfig(requestedModel);
            currentModel = appliedModel ?? undefined;
            applied.model = appliedModel;
        }

        if (nextPermissionMode !== undefined) {
            const sessionInstance = sessionWrapperRef.current;
            if (sessionInstance) {
                // Throws when Cursor refuses, so the hub keeps the previous mode.
                // currentPermissionMode follows via onPermissionModeChanged.
                try {
                    await sessionInstance.applyPermissionMode(nextPermissionMode);
                } finally {
                    sessionInstance.pushKeepAlive();
                }
            } else {
                currentPermissionMode = nextPermissionMode;
            }
            // A newer change may have replaced this one while Cursor was answering.
            applied.permissionMode = currentPermissionMode;
        }

        return {
            applied: Object.keys(applied).length > 0
                ? applied
                : { permissionMode: currentPermissionMode }
        };
    });

    let crashed = false;

    try {
        await loop({
            path: workingDirectory,
            startingMode,
            messageQueue,
            api,
            session,
            cursorArgs: opts.cursorArgs,
            cursorWorktree: opts.cursorWorktree,
            cursorAddDirs: opts.cursorAddDirs,
            startedBy,
            permissionMode: currentPermissionMode,
            resumeSessionId: opts.resumeSessionId,
            model: opts.model,
            sessionMetadata: bootstrap.metadata,
            onModeChange: createModeChangeHandler(session),
            onPermissionModeChanged: (permissionMode) => {
                currentPermissionMode = permissionMode;
            },
            onSessionReady: (instance) => {
                sessionWrapperRef.current = instance;
                syncSessionMode();
            }
        });
    } catch (error) {
        crashed = true;
        const errMsg = error instanceof Error ? error.message : String(error);
        session.sendSessionEvent({
            type: 'message',
            message: `Cursor Agent failed: ${errMsg}`
        });
        lifecycle.markCrash(error);
        logger.debug('[cursor] Loop error:', error);
    } finally {
        displayLinksLoopback?.stop();
        const localFailure = sessionWrapperRef.current?.localLaunchFailure;
        if (localFailure?.exitReason === 'exit') {
            lifecycle.setExitCode(1);
            lifecycle.setArchiveReason(`Local launch failed: ${formatFailureReason(localFailure.message)}`);
            lifecycle.setSessionEndReason('error');
        } else if (!crashed && !shuttingDown) {
            lifecycle.setSessionEndReason('completed');
        }
        await lifecycle.cleanupAndExit();
    }
}
