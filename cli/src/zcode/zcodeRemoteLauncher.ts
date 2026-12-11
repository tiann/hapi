import React from 'react';
import { logger } from '@/ui/logger';
import { convertAgentMessage } from '@/agent/messageConverter';
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import type { AgentMessage, McpServerStdio, PromptContent } from '@/agent/types';
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason,
} from '@/modules/common/remote/RemoteLauncherBase';
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay';
import type { ZcodeSession } from './session';
import type { PermissionMode } from './types';
import { createZcodeBackend } from './utils/zcodeBackend';
import { ZcodePermissionHandler } from './utils/permissionHandler';
import { resolveZcodeLaunch } from './utils/config';

/**
 * Remote-only launcher: drives a `zcode app-server` child process through the
 * ZCode Protocol and relays messages/permissions to the hub. Mirrors
 * KimiRemoteLauncher's structure but uses ZCodeSdkBackend and the generic
 * RemoteModeDisplay (no local-switch action — v1 has no TUI handoff yet).
 */
class ZcodeRemoteLauncher extends RemoteLauncherBase {
    private readonly session: ZcodeSession;
    private readonly model?: string;
    private backend: ReturnType<typeof createZcodeBackend> | null = null;
    private shutdownRequested = false;
    private disconnectPromise: Promise<void> | undefined;
    private permissionHandler: ZcodePermissionHandler | null = null;
    private happyServer: { stop: () => void } | null = null;
    private abortController = new AbortController();
    private zcodeSessionId: string | null = null;
    private displayModel: string | null = null;
    private displayPermissionMode: PermissionMode | null = null;

    constructor(session: ZcodeSession, opts: { model?: string }) {
        super(process.env.DEBUG ? session.logPath : undefined);
        this.session = session;
        this.model = opts.model;
    }

    public async launch(): Promise<RemoteLauncherExitReason> {
        const running = this.start({
            onExit: () => this.handleExitFromUi(),
            // Space-to-switch-to-local in the remote display: hands the session
            // to zcodeLocalLauncher (native `zcode tui --resume`) instead of
            // bouncing straight back to remote. Same requestExit('switch') path
            // the RPC onSwitch handler uses.
            onSwitchToLocal: () => this.handleSwitchRequest(),
        }).catch((error) => {
            if (!this.shutdownRequested) throw error;
            logger.debug('[zcode-remote] Launcher failed during shutdown', error);
            return 'exit' as const;
        });

        this.session.setKillHandler(() => {
            this.shutdownRequested = true;
            this.exitReason = 'exit';
            return this.requestExit('exit', () => this.handleAbort(true));
        });

        try {
            const reason = await running;
            return this.shutdownRequested ? 'exit' : reason;
        } finally {
            this.session.setKillHandler(() => {});
        }
    }

    protected getCurrentSessionId(): string | null {
        return this.zcodeSessionId;
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, { ...context, agentLabel: 'ZCode' });
    }

    protected async runMainLoop(): Promise<void> {
        const session = this.session;
        const messageBuffer = this.messageBuffer;

        const { server: happyServer, mcpServers } = await buildHapiMcpBridge(session.client, {
            skillLookup: { workingDirectory: session.path, flavor: 'zcode' },
        });
        this.happyServer = happyServer;
        if (this.shouldExit) return;

        const launch = resolveZcodeLaunch();
        const backend = createZcodeBackend({
            command: launch.command,
            args: [...launch.args, 'app-server', '--surface', 'terminal'],
            spawnCwd: session.path,
        });
        this.backend = backend;

        await backend.initialize();
        if (this.shouldExit) return;

        const zcodeMcpServers = toMcpServerStdio(mcpServers);
        let zcodeSessionId: string;
        if (session.sessionId) {
            try {
                zcodeSessionId = await backend.loadSession({
                    sessionId: session.sessionId,
                    cwd: session.path,
                    mcpServers: zcodeMcpServers,
                });
            } catch (error) {
                if (this.shouldExit) return;
                logger.warn('[zcode-remote] resume failed, starting a new session', error);
                session.sendSessionEvent({ type: 'message', message: 'ZCode resume failed; starting a new session.' });
                zcodeSessionId = await backend.newSession({ cwd: session.path, mcpServers: zcodeMcpServers });
            }
        } else {
            zcodeSessionId = await backend.newSession({ cwd: session.path, mcpServers: zcodeMcpServers });
        }
        if (this.shouldExit) return;
        this.zcodeSessionId = zcodeSessionId;
        session.onSessionFound(zcodeSessionId);

        // If the app-server cold-evicts this session (created but never prompted,
        // ~15-20 min idle), prompt() recreates it and fires this callback — sync
        // both the loop-local id and the field so the next turn and aborts use it.
        backend.onSessionRecreated((newId) => {
            zcodeSessionId = newId;
            this.zcodeSessionId = newId;
            session.onSessionFound(newId);
        });

        this.permissionHandler = new ZcodePermissionHandler(
            session.client,
            backend,
            () => session.getPermissionMode() as PermissionMode | undefined,
        );

        if (this.model) {
            try {
                await backend.setModel(zcodeSessionId, this.model);
                this.displayModel = this.model;
                messageBuffer.addMessage(`[MODEL:${this.model}]`, 'system');
            } catch (error) {
                logger.warn('[zcode-remote] initial model switch failed', error);
            }
        }

        this.setupAbortHandlers(
            session.client.rpcHandlerManager,
            {
                onAbort: () => this.handleAbort(),
                onSwitch: () => this.handleSwitchRequest(),
            },
            () => this.abortController.abort(),
            () => {
                if (this.abortController.signal.aborted) this.abortController = new AbortController();
            },
        );

        const sendReady = () => {
            session.sendSessionEvent({ type: 'ready' });
        };

        while (!this.shouldExit) {
            await this.waitForAbortBarrier();
            if (this.shouldExit) break;
            const waitSignal = this.abortController.signal;
            const batch = await session.queue.waitForDeferredBatch(waitSignal);
            if (!batch) {
                if (waitSignal.aborted && !this.shouldExit) continue;
                break;
            }

            let batchSettled = false;
            const requeue = () => {
                if (!session.queue.isClosed()) {
                    session.queue.unshiftBatch(batch);
                    batchSettled = true;
                }
            };
            try {
                if (this.shouldExit) break;
                // Dispatch commit point: the hub ack only fires once the turn is
                // really going out.
                batchSettled = true;
                session.queue.commitBatch(batch);
            } finally {
                if (!batchSettled) session.queue.releaseBatch(batch);
            }

            this.applyDisplayMode(batch.mode.permissionMode);
            messageBuffer.addMessage(batch.message, 'user');

            const promptContent: PromptContent[] = [{ type: 'text', text: batch.message }];
            session.onThinkingChange(true);

            try {
                await backend.prompt(zcodeSessionId, promptContent, (message: AgentMessage) => {
                    this.handleAgentMessage(message);
                });
            } catch (error) {
                if (this.shouldExit) break;
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.warn('[zcode-remote] prompt failed', { message: errorMessage });
                session.sendSessionEvent({ type: 'message', message: `ZCode prompt failed: ${errorMessage}` });
                messageBuffer.addMessage(`ZCode prompt failed: ${errorMessage}`, 'status');
            } finally {
                session.onThinkingChange(false);
                await this.permissionHandler?.cancelAll('Prompt finished');
                if (session.queue.size() === 0 && !this.shouldExit) sendReady();
            }
        }
    }

    private async disconnectBackend(): Promise<void> {
        this.disconnectPromise ??= this.backend?.disconnect();
        await this.disconnectPromise;
    }

    protected async cleanup(): Promise<void> {
        this.clearAbortHandlers(this.session.client.rpcHandlerManager);
        try {
            try {
                if (this.permissionHandler) {
                    await this.permissionHandler.cancelAll('Session ended');
                    this.permissionHandler = null;
                }
            } finally {
                await this.disconnectBackend();
            }
        } catch (error) {
            if (!this.shutdownRequested) throw error;
            logger.debug('[zcode-remote] Error during launcher cleanup', error);
        } finally {
            this.backend = null;
            if (this.happyServer) {
                this.happyServer.stop();
                this.happyServer = null;
            }
        }
    }

    private handleAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(message, this.displayModel ?? undefined);
        if (converted) {
            this.session.sendAgentMessage(converted);
        }

        switch (message.type) {
            case 'text':
                if (!message.live) this.messageBuffer.addMessage(message.text, 'assistant');
                break;
            case 'reasoning':
                this.messageBuffer.addMessage(`[Thinking] ${message.text.substring(0, 100)}...`, 'system');
                break;
            case 'tool_call':
                this.messageBuffer.addMessage(`Tool call: ${message.name}`, 'tool');
                break;
            case 'tool_result':
                this.messageBuffer.addMessage('Tool result received', 'result');
                break;
            case 'usage':
                break;
            case 'plan':
                this.messageBuffer.addMessage('Plan updated', 'status');
                break;
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status');
                break;
            case 'generated_image':
                this.messageBuffer.addMessage(`Generated image: ${message.fileName}`, 'assistant');
                break;
            case 'turn_complete':
                this.messageBuffer.addMessage('Turn complete', 'status');
                break;
            case 'round_summary':
                break;
            default:
                break;
        }
    }

    private applyDisplayMode(permissionMode?: PermissionMode): void {
        if (permissionMode && permissionMode !== this.displayPermissionMode) {
            this.displayPermissionMode = permissionMode;
            this.messageBuffer.addMessage(`[MODE:${permissionMode}]`, 'system');
        }
    }

    private async handleAbort(leavingRemote = false): Promise<void> {
        if (leavingRemote) {
            this.abortController.abort();
            this.abortController = new AbortController();
        }
        const backend = this.backend;
        if (backend && this.zcodeSessionId) {
            await backend.cancelPrompt(this.zcodeSessionId);
        }
        await this.permissionHandler?.cancelAll('User aborted');
        this.session.sendSessionEvent({ type: 'message', message: 'Session aborted' });
        if (leavingRemote) {
            this.session.queue.reset();
        }
        this.session.onThinkingChange(false);
        this.abortController.abort();
        this.abortController = new AbortController();
        this.messageBuffer.addMessage('Turn aborted', 'status');
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', () => this.handleAbort(true));
    }

    private async handleSwitchRequest(): Promise<void> {
        await this.requestExit('switch', () => this.handleAbort(true));
    }

    protected override onTerminalTeardownRejected(): void {
        this.session.queue.reset();
        this.abortController.abort();
    }
}

function toMcpServerStdio(config: Record<string, { command: string; args: string[] }>): McpServerStdio[] {
    return Object.entries(config).map(([name, entry]) => ({
        name,
        command: entry.command,
        args: entry.args,
        env: [],
    }));
}

export async function zcodeRemoteLauncher(
    session: ZcodeSession,
    opts: { model?: string },
): Promise<'switch' | 'exit'> {
    const launcher = new ZcodeRemoteLauncher(session, opts);
    return launcher.launch();
}