import { logger } from '@/ui/logger';
import { zcodeLoop } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { zcodeBatchModeHash } from './utils/modeHash';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import type { AgentState } from '@/api/types';
import type { ZcodeSession } from './session';
import type { ZcodeMode, PermissionMode } from './types';
import { bootstrapExistingSession, bootstrapSession } from '@/agent/sessionFactory';
import { registerLocalHandoffHandler } from '@/agent/localHandoff';
import { createModeChangeHandler, createRunnerLifecycle, setControlledByUser } from '@/agent/runnerLifecycle';
import { isPermissionModeAllowedForFlavor } from '@hapi/protocol';
import { PermissionModeSchema } from '@hapi/protocol/schemas';
import { formatMessageWithAttachments } from '@/utils/attachmentFormatter';
import { getInvokedCwd } from '@/utils/invokedCwd';

export async function runZcode(opts: {
    startedBy?: 'runner' | 'terminal';
    startingMode?: 'local' | 'remote';
    permissionMode?: PermissionMode;
    model?: string;
    effort?: string;
    resumeSessionId?: string;
    existingSessionId?: string;
    /** Fresh machine-spawn prealloc stub (`--hapi-session-id`); adopt via bootstrapSession. */
    reservedSessionId?: string;
    workingDirectory?: string;
} = {}): Promise<void> {
    const workingDirectory = opts.workingDirectory ?? getInvokedCwd();
    const startedBy = opts.startedBy ?? 'terminal';

    logger.debug(`[zcode] Starting with options: startedBy=${startedBy}, startingMode=${opts.startingMode}`);

    // v1 is remote-only; a runner spawn never starts in local mode.
    if (startedBy === 'runner' && opts.startingMode === 'local') {
        logger.debug('[zcode] Runner spawn requested local mode; forcing remote');
        opts.startingMode = 'remote';
    }

    const initialState: AgentState = {
        controlledByUser: false,
    };

    const bootstrap = opts.existingSessionId
        ? await bootstrapExistingSession({
            sessionId: opts.existingSessionId,
            flavor: 'zcode',
            startedBy,
            workingDirectory,
        })
        : await bootstrapSession({
            flavor: 'zcode',
            startedBy,
            workingDirectory,
            agentState: initialState,
            model: opts.model,
            reservedSessionId: opts.reservedSessionId,
            // F1: stable tag so a `--resume` relaunch reuses the same hub session
            // instead of minting a new one per launch. getOrCreateSession matches
            // on tag+namespace (codex precedent: codex/shared/attached.ts
            // `codex-desktop:${seed}`). Without it every runner restart created a
            // fresh hub row (773e2ca5→f54e3440→d7909301→2f5de6d0→3a978c6a).
            tag: opts.resumeSessionId ? `zcode-resume:${opts.resumeSessionId}` : undefined,
        });
    const { api, session } = bootstrap;

    const startingMode: 'local' | 'remote' = opts.startingMode ?? 'remote';

    setControlledByUser(session, startingMode);

    const messageQueue = new MessageQueue2<ZcodeMode>(zcodeBatchModeHash);

    const sessionWrapperRef: { current: ZcodeSession | null } = { current: null };
    let currentPermissionMode: PermissionMode = opts.permissionMode ?? 'default';
    let sessionModel: string | null = opts.model ?? null;
    let sessionEffort: string | null = opts.effort ?? null;

    let shuttingDown = false;
    const lifecycle = createRunnerLifecycle({
        session,
        logTag: 'zcode',
        stopKeepAlive: () => sessionWrapperRef.current?.stopKeepAlive(),
        onBeforeClose: () => {
            shuttingDown = true;
            return sessionWrapperRef.current?.kill().catch((error) => logger.debug('[zcode] Launcher kill failed', error));
        },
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
        sessionInstance.setModel(sessionModel);
        sessionInstance.setEffort(sessionEffort);
        sessionInstance.pushKeepAlive();

        logger.debug(`[zcode] Synced session config: permissionMode=${currentPermissionMode}, model=${sessionModel}`);
    };

    session.onUserMessage((message, localId) => {
        const formattedText = formatMessageWithAttachments(message.content.text, message.content.attachments);
        const mode: ZcodeMode = {
            permissionMode: currentPermissionMode,
            model: sessionModel ?? undefined,
            effort: sessionEffort,
        };
        messageQueue.push(formattedText, mode, localId);
    });

    session.onCancelQueuedMessage((localId) => {
        const removed = messageQueue.cancelByLocalId(localId);
        logger.debug(`[zcode] cancelByLocalId(${localId}): ${removed ? 'removed' : 'not found (best-effort)'}`);
        return removed;
    });

    const resolvePermissionMode = (value: unknown): PermissionMode => {
        const parsed = PermissionModeSchema.safeParse(value);
        if (!parsed.success || !isPermissionModeAllowedForFlavor(parsed.data, 'zcode')) {
            throw new Error('Invalid permission mode');
        }
        return parsed.data as PermissionMode;
    };

    const resolveOptionalString = (value: unknown, label: string): string | null => {
        if (value === null) return null;
        if (typeof value !== 'string' || value.trim().length === 0) {
            throw new Error(`Invalid ${label}`);
        }
        return value.trim();
    };

    session.rpcHandlerManager.registerHandler('set-session-config', async (payload: unknown) => {
        if (!payload || typeof payload !== 'object') {
            throw new Error('Invalid session config payload');
        }
        const config = payload as { permissionMode?: unknown; model?: unknown; effort?: unknown };
        const applied: Record<string, unknown> = {};

        if (config.permissionMode !== undefined) {
            currentPermissionMode = resolvePermissionMode(config.permissionMode);
            applied.permissionMode = currentPermissionMode;
        }
        if (config.model !== undefined) {
            sessionModel = resolveOptionalString(config.model, 'model');
            applied.model = sessionModel;
        }
        if (config.effort !== undefined) {
            sessionEffort = resolveOptionalString(config.effort, 'effort');
            applied.effort = sessionEffort;
        }

        syncSessionMode();
        return { applied };
    });

    let crashed = false;

    try {
        await zcodeLoop({
            path: workingDirectory,
            startingMode,
            startedBy,
            messageQueue,
            session,
            api,
            permissionMode: currentPermissionMode,
            model: sessionModel ?? undefined,
            resumeSessionId: opts.resumeSessionId,
            onModeChange: createModeChangeHandler(session),
            onSessionReady: (instance) => {
                sessionWrapperRef.current = instance;
                syncSessionMode();
            },
        });
    } catch (error) {
        crashed = true;
        lifecycle.markCrash(error);
        logger.debug('[zcode] Loop error:', error);
    } finally {
        const localFailure = sessionWrapperRef.current?.localLaunchFailure;
        if (localFailure?.exitReason === 'exit') {
            lifecycle.setExitCode(1);
            lifecycle.setArchiveReason(`Local launch failed: ${localFailure.message.slice(0, 200)}`);
            lifecycle.setSessionEndReason('error');
        } else if (!crashed && !shuttingDown) {
            lifecycle.setSessionEndReason('completed');
        }
        await lifecycle.cleanupAndExit();
    }
}