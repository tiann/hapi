import { logger } from '@/ui/logger';
import { kimiLocal } from './kimiLocal';
import { KimiSession } from './session';
import type { PermissionMode } from './types';
import { BaseLocalLauncher } from '@/modules/common/launcher/BaseLocalLauncher';
import { createNativeSessionTitleMetadataSync } from '@/agent/nativeSessionTitle';
import { createKimiWireLocator, type KimiWireLocator } from './utils/kimiWireLocator';
import { convertKimiWireEvent, createKimiWireScanner, type KimiWireScanner } from './utils/kimiWireScanner';
import type { KimiWireBaseline } from './utils/kimiWireFingerprint';
import { createKimiSessionTitleWatcher, type KimiSessionTitleWatcher } from './utils/kimiSessionTitleWatcher';

function mapApprovalMode(mode: PermissionMode | undefined): { yolo: boolean; plan: boolean } {
    if (!mode || mode === 'default' || mode === 'read-only') {
        return { yolo: false, plan: false };
    }
    if (mode === 'yolo' || mode === 'safe-yolo') {
        return { yolo: true, plan: false };
    }
    return { yolo: false, plan: false };
}

export async function kimiLocalLauncher(
    session: KimiSession,
    opts: {
        model?: string;
    }
): Promise<'switch' | 'exit'> {
    // Local mode spawns the kimi TUI directly. Mirror conversation events from
    // wire.jsonl and Kimi's authoritative native title from state.json.
    let shuttingDown = false;
    let scanner: KimiWireScanner | null = null;
    let titleWatcher: KimiSessionTitleWatcher | null = null;
    let pendingScannerSetup: Promise<void> | null = null;
    let pendingTitleWatcherSetup: Promise<void> | null = null;
    const syncTitle = createNativeSessionTitleMetadataSync(session.client);

    const attachWireScanner = (wirePath: string, wireBaseline?: KimiWireBaseline): Promise<void> => {
        const setup = (async () => {
            const created = await createKimiWireScanner({
                wirePath,
                wireBaseline,
                onEvent: (event) => {
                    const converted = convertKimiWireEvent(event, session.getModel() ?? opts.model);
                    if (!converted) {
                        return;
                    }
                    if (converted.userMessage) {
                        session.sendUserMessage(converted.userMessage);
                    }
                    if (converted.message) {
                        session.sendAgentMessage(converted.message);
                    }
                }
            });
            if (shuttingDown) {
                await created.cleanup();
                return;
            }
            scanner = created;
            logger.debug(`[kimi-local]: Attached wire scanner to ${wirePath}`);
        })();
        pendingScannerSetup = setup.catch((error) => {
            logger.warn(`[kimi-local]: Wire scanner setup failed for ${wirePath}`, error);
        }).finally(() => {
            pendingScannerSetup = null;
        });
        return pendingScannerSetup;
    };

    const attachTitleWatcher = (statePath: string): Promise<void> => {
        const setup = (async () => {
            const created = await createKimiSessionTitleWatcher({
                statePath,
                onTitle: syncTitle
            });
            if (shuttingDown) {
                await created.cleanup();
                return;
            }
            titleWatcher = created;
            logger.debug(`[kimi-local]: Attached title watcher to ${statePath}`);
        })();
        pendingTitleWatcherSetup = setup.catch((error) => {
            logger.warn(`[kimi-local]: Title watcher setup failed for ${statePath}`, error);
        }).finally(() => {
            pendingTitleWatcherSetup = null;
        });
        return pendingTitleWatcherSetup;
    };

    let launcher: BaseLocalLauncher | null = null;

    const isSwitchOrAbort = (): boolean => {
        if (shuttingDown) {
            return true;
        }
        const control = launcher?.control;
        if (!control) {
            return false;
        }
        return control.abortSignal.aborted || control.getExitReason() !== null;
    };

    const locator: KimiWireLocator = createKimiWireLocator({
        cwd: session.path,
        resumeSessionId: session.sessionId,
        onLocated: ({ sessionId, wirePath, statePath, wireBaseline }) => {
            // Publish only if no switch or abort has started by the time of
            // publication. Never call requestExit() here: if a web prompt
            // arrives right after publication, BaseLocalLauncher must still be
            // free to switch to remote with the published id.
            if (isSwitchOrAbort()) {
                return;
            }
            session.onSessionFound(sessionId);
            void attachWireScanner(wirePath, wireBaseline);
            void attachTitleWatcher(statePath);
        },
        onAmbiguous: (sessionIds) => {
            logger.warn(`[kimi-local]: Multiple fresh kimi sessions found (${sessionIds.join(', ')}); session sync disabled for this launch`);
        }
    });

    launcher = new BaseLocalLauncher({
        label: 'kimi-local',
        failureLabel: 'Local Kimi process failed',
        queue: session.queue,
        rpcHandlerManager: session.client.rpcHandlerManager,
        startedBy: session.startedBy,
        startingMode: session.startingMode,
        launch: async (abortSignal) => {
            if (abortSignal.aborted) {
                return;
            }
            // Capture the pre-existing-session snapshot right before spawning
            // so a pre-launch switch skips baseline I/O entirely and the newly
            // spawned session cannot be captured in the snapshot.
            // A web handoff during resume preparation waits for the journal fingerprint read to finish.
            await locator.prepare(abortSignal);
            if (abortSignal.aborted) {
                return;
            }
            const approval = mapApprovalMode(session.getPermissionMode() as PermissionMode | undefined);
            await kimiLocal({
                path: session.path,
                sessionId: session.sessionId,
                abort: abortSignal,
                model: opts.model,
                yolo: approval.yolo,
                plan: approval.plan,
                onSpawn: (childPid) => {
                    if (!isSwitchOrAbort()) {
                        locator.activate(childPid);
                    }
                }
            });
        },
        sendFailureMessage: (message) => {
            session.sendSessionEvent({ type: 'message', message });
        },
        recordLocalLaunchFailure: (message, exitReason) => {
            session.recordLocalLaunchFailure(message, exitReason);
        }
    });

    // Retain abort handling across launcher.run() so a switch or abort
    // immediately stops polling and discards any in-flight scan result.
    const abortSignal = launcher.control?.abortSignal;
    const onAbort = () => {
        void locator.cleanup();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    try {
        return await launcher.run();
    } finally {
        abortSignal?.removeEventListener('abort', onAbort);
        await locator.cleanup();
        shuttingDown = true;
        if (pendingScannerSetup) {
            await pendingScannerSetup;
        }
        if (pendingTitleWatcherSetup) {
            await pendingTitleWatcherSetup;
        }
        const activeScanner = scanner as KimiWireScanner | null;
        if (activeScanner) {
            await activeScanner.cleanup();
            scanner = null;
        }
        const activeTitleWatcher = titleWatcher as KimiSessionTitleWatcher | null;
        if (activeTitleWatcher) {
            await activeTitleWatcher.cleanup();
            titleWatcher = null;
        }
    }
}
