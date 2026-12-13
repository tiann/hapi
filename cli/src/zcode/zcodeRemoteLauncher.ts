import React from 'react';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '@/ui/logger';
import { convertAgentMessage } from '@/agent/messageConverter';
import { resolveZcodeDaemonEndpoint } from '@/zcode/shared/attached';
import { ZCodeDaemonClient } from '@/zcode/zcodeDaemonClient';
import { ZcodeDaemonTransport } from '@/zcode/zcodeDaemonTransport';
import { buildHapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { registerSessionConfigRpc } from '@/agent/sessionConfigRpc';
import { parseSpecialCommand } from '@/parsers/specialCommands';
import type { AgentMessage, McpServerStdio, PromptContent } from '@/agent/types';
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason,
} from '@/modules/common/remote/RemoteLauncherBase';
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay';
import type { ZcodeSession } from './session';
import type { PermissionMode, ZCodeGoalTarget, ZCodeMessageRecord } from './types';
import { createZcodeBackend, extractGoalTarget, type ZCodeSdkBackend } from './utils/zcodeBackend';
import { ZcodePermissionHandler } from './utils/permissionHandler';
import { resolveZcodeLaunch } from './utils/config';
import { zcodeBatchModeHash } from './utils/modeHash';
import { convertRecordToWire, convertRecordsToWire, type BackfillMessage } from './backfillConverter';

const GOAL_ACTIONS = new Set(['show', 'set', 'replace', 'clear', 'pause', 'resume']);

/** Chunked full-history backfill: records per emit burst + pause between. */
const BACKFILL_CHUNK_SIZE = 50;
const BACKFILL_CHUNK_DELAY_MS = 25;

/** Mirror pull loop cadence (idle / while a turn is active). */
const MIRROR_TICK_IDLE_MS = 3000;
const MIRROR_TICK_ACTIVE_MS = 1500;

/** Bounded idle-wait during cleanup so a restart doesn't cancel a live turn. */
const CLEANUP_TURN_IDLE_WAIT_MS = 120_000;

/**
 * ZCode native mode → HAPI permission mode (inverse of the backend MODE_MAP:
 * build/edit/plan/yolo/guarded ↔ default/acceptEdits/plan/yolo/autoReview).
 */
const NATIVE_TO_PERMISSION_MODE: Record<string, PermissionMode> = {
    build: 'default',
    edit: 'acceptEdits',
    plan: 'plan',
    yolo: 'yolo',
    guarded: 'autoReview',
    auto: 'default',
};

/**
 * Display-only project folder: when `cwd` is not itself a git repo, probe
 * one level down for git repos and adopt a UNIQUE match (ZCode draft
 * workspaces wrap the project — `draft-<uuid>/hapi`; a broad home dir with
 * several repos stays unpinned). Never changes cwd semantics.
 */
export function probeProjectPath(cwd: string): string | null {
    try {
        if (existsSync(join(cwd, '.git'))) return null;
        const gitChildren: string[] = [];
        for (const entry of readdirSync(cwd, { withFileTypes: true })) {
            if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
            if (existsSync(join(cwd, entry.name, '.git'))) gitChildren.push(entry.name);
        }
        return gitChildren.length === 1 ? join(cwd, gitChildren[0]) : null;
    } catch {
        return null;
    }
}

/**
 * `/goal` chat command (mirrors the ZCode TUI's goal slash): bare `/goal`
 * shows, a reserved word dispatches the action, anything else sets the
 * objective. Probe-verified protocol: session/goal {action, objective?}.
 */
export function parseGoalCommand(message: string): { action: 'show' | 'set' | 'replace' | 'clear' | 'pause' | 'resume'; objective?: string } | null {
    const trimmed = message.trim();
    if (trimmed === '/goal') return { action: 'show' };
    if (!trimmed.startsWith('/goal ')) return null;
    const rest = trimmed.slice('/goal '.length).trim();
    if (!rest) return { action: 'show' };
    const lower = rest.toLowerCase();
    if (GOAL_ACTIONS.has(lower)) return { action: lower as 'show' | 'set' | 'replace' | 'clear' | 'pause' | 'resume' };
    return { action: 'set', objective: rest };
}

const GOAL_STATUSES = ['active', 'paused', 'budgetLimited', 'complete', 'blocked', 'usageLimited'] as const;
type GoalStatus = (typeof GOAL_STATUSES)[number];

/** ZCode target.status → ThreadGoalStatus (snake_case tolerated). */
function mapGoalStatus(status: unknown): GoalStatus {
    const raw = typeof status === 'string' ? status : '';
    const normalized = raw === 'usage_limited' ? 'usageLimited' : raw === 'budget_limited' ? 'budgetLimited' : raw;
    return (GOAL_STATUSES as readonly string[]).includes(normalized) ? (normalized as GoalStatus) : 'active';
}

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
    /** The running turn that can take a steered queue row, if any. */
    private steerTarget: { modeHash: string | null; signal: AbortSignal } | null = null;
    /** Mode hash of the batch currently being dispatched (steer admission check). */
    private activeModeHash: string | null = null;
    /** Last `session/subagents` digest, for post-turn change detection. */
    private lastSubagentDigest: string | null = null;
    /**
     * Cumulative `session/usage` snapshot from the previous settled turn — the
     * per-turn delta (`info.last`) for the emitted token_count usage message.
     * The hub diffs cumulative snapshots per stream, so a missed emission only
     * delays a turn's usage until the next one rather than losing it.
     */
    private lastUsageSnapshot: {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
    } | null = null;
    /**
     * Latest context-window usage (F2), read from the session projection
     * (session/read) at turn end. The web context bar falls back to cumulative
     * inputTokens when a token_count emit carries no contextTokens, so "ctx"
     * would read the whole-session total (e.g. 20.7M) instead of the live
     * context size. Forwarded on the recordTurnUsage emit.
     */
    private latestContextTokens: number | null = null;
    private latestContextWindow: number | null = null;
    /**
     * F3: native messageIds of mirrored (desktop-origin) user messages awaiting
     * a conversationHistoryPoints metadata write. Accumulated by emitWireMessage
     * and flushed in one merged updateMetadata (the backfill merges into the
     * launch write; the mirror loop flushes per batch) so separate writes don't
     * race the client's metadata state.
     */
    private readonly pendingMirrorPoints = new Set<string>();
    /** Last emitted goal JSON, for diff-based thread_goal_updated emits. */
    private lastGoalEmitJson: string | null = null;
    /** Last applied native title, for dedupe. */
    private lastTitle: string | null = null;
    /** Native messageIds already emitted to the hub (backfill + mirror). */
    private readonly emittedMessageIds = new Set<string>();
    /** Own-turn prompt messageIds (turn.started envelope) — mirror dedupe. */
    private readonly ownPromptMessageIds = new Set<string>();
    /** Mirror pull-loop cursors and timer. */
    private mirrorTimer: ReturnType<typeof setTimeout> | null = null;
    private mirrorCursorMessageId: string | undefined;
    private mirrorCursorSeq: number | undefined;
    private mirrorBusy = false;
    /** messageId → last-seen parts hash; finalized when unchanged across pulls. */
    private readonly mirrorPending = new Map<string, string>();
    /** Own turns completed — the mirror loop retires once push fan-out activates. */
    private ownTurnsCompleted = 0;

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
        // Path-A attach mode (HAPI_ZCODE_ATTACH_DAEMON=1): ride the runtime
        // daemon's WS /ws instead of spawning a private `zcode app-server` — a
        // turn sent through this backend then runs in the same session engine
        // the desktop window observes (live sync). loadSession/subscribeToSession
        // flow through the adapter's session/resume + event-tail mappings.
        // # shortcut: env-flag gate; wire session-metadata attach detection when
        //   the ② local-identity host-mismatch bypass lands.
        let daemonTransport: ZcodeDaemonTransport | undefined;
        if (process.env.HAPI_ZCODE_ATTACH_DAEMON === '1') {
            const endpoint = await resolveZcodeDaemonEndpoint();
            daemonTransport = new ZcodeDaemonTransport({
                client: new ZCodeDaemonClient({
                    url: endpoint.url,
                    token: endpoint.token,
                    channel: 'zcode-agent',
                    // Daemon supervisor restarts drift the port (status.json);
                    // re-resolve on every reconnect attempt so the mirror loop
                    // survives a SIGSEGV instead of freezing forever.
                    reconnect: true,
                    reResolve: resolveZcodeDaemonEndpoint,
                }),
                workspacePath: session.path,
                runtimePolicy: 'start-if-needed',
            });
        }
        const backend = createZcodeBackend({
            command: launch.command,
            args: [...launch.args, 'app-server', '--surface', 'terminal'],
            spawnCwd: session.path,
            ...(daemonTransport ? { transport: daemonTransport } : {}),
        });
        this.backend = backend;

        await backend.initialize();
        if (this.shouldExit) return;

        // Steer observability: `turn.steerQueued` / `turn.steerDrained` envelopes
        // fire when a steer is queued or injected into the active turn (this
        // backend's sends, or another surface steering the shared session).
        backend.onSteerEvent((kind, payload) => {
            if (kind === 'queued') {
                const preview = typeof payload.inputPreview === 'string' && payload.inputPreview.length > 0
                    ? payload.inputPreview
                    : 'a steered input';
                this.messageBuffer.addMessage(`[STEER] Queued into the active turn: ${preview.slice(0, 120)}`, 'system');
            } else {
                const drained = Array.isArray(payload.drainedInputs) ? payload.drainedInputs.length : 0;
                const injected = Array.isArray(payload.injectedMessageIds) ? payload.injectedMessageIds.length : 0;
                this.messageBuffer.addMessage(
                    `[STEER] Drained ${Math.max(drained, injected)} steered input(s) into the turn`,
                    'system',
                );
            }
        });

        // Native title sync: ZCode generates session titles (titleUpdated
        // envelope family) and carries the current one in the resume
        // response. Mirror the ACP convention — never overwrite a user
        // `name`, a title lock, or a manual MCP title.
        backend.onTitle((title) => this.applyNativeTitle(title));

        const zcodeMcpServers = toMcpServerStdio(mcpServers);
        let zcodeSessionId: string;
        // Captured before onSessionFound fills session.sessionId on both paths.
        const isResume = Boolean(session.sessionId);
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

        // Resume backfill: mirror the native title + the FULL user-visible
        // history (parts-level: text/reasoning/tool-call/compaction) into the
        // hub transcript, so a resumed (e.g. desktop-attached) session starts
        // with desktop parity instead of an empty room.
        this.applyNativeTitle(backend.getResumeTitle() ?? '');
        // Own-turn marker feed: turn.started envelopes carry the prompt
        // messageId; the mirror pull loop dedupes own assistant messages with it.
        backend.onTurnStarted((promptMessageId) => { this.ownPromptMessageIds.add(promptMessageId); });
        // Project folder display: label the phone's directory folder with the
        // real project (git-root probe), not the draft workspace uuid.
        const projectPath = probeProjectPath(session.path);
        let backfillLastMessageId: string | undefined;
        if (isResume) {
            backfillLastMessageId = await this.emitBackfill(session, backend);
            // Live push subscription (fan-out works for processes that run
            // turns; the pull loop below mirrors FOREIGN-surface turns, which
            // never reach a subscribe-only process — probe-verified).
            try {
                await backend.subscribeToSession(zcodeSessionId);
            } catch (error) {
                if (this.shouldExit) return;
                logger.warn('[zcode-remote] resume subscribe failed (mirroring waits for first send)', error);
            }
            // Config sync: mirror the native session config (model/mode/effort,
            // seeded from the resume `settings` snapshot) into hub session
            // state via keepalive, so the phone picker shows reality on attach.
            const modelsMeta = backend.getSessionModelsMetadata(zcodeSessionId);
            const nativeMode = backend.getCurrentMode();
            const thought = backend.getThoughtLevelConfigOption(zcodeSessionId);
            if (modelsMeta?.currentModelId) session.setModel(modelsMeta.currentModelId);
            if (nativeMode && NATIVE_TO_PERMISSION_MODE[nativeMode]) {
                session.setPermissionMode(NATIVE_TO_PERMISSION_MODE[nativeMode]);
            }
            if (thought?.currentValue) session.setEffort(thought.currentValue);
            session.pushKeepAlive();
            // Mirror pull loop: foreign-surface turns (the desktop window)
            // never fan out to a subscribe-only process — pull messages and
            // events incrementally instead.
            this.startMirrorLoop(session, backend, zcodeSessionId);
        }

        // ONE metadata write for all keys (see emitBackfill — the client
        // metadata state is not synchronous across separate writes).
        // C14: publish conversation-history capabilities so the web thread
        // renders fork/rewind actions on user messages. The launcher handles
        // ForkConversation / PreviewForkBoundary / RewindConversation RPCs
        // (rewind requires a mapped message boundary — own turns + F3 mirror).
        // F3: merge the backfill's mirrored user-message fork points here (the
        // mirror loop flushes its own incrementally via flushMirrorPoints).
        const mirrorPoints = this.pendingMirrorPoints.size > 0
            ? Object.fromEntries([...this.pendingMirrorPoints].map((id) => [id, true as const]))
            : null;
        this.pendingMirrorPoints.clear();
        session.client.updateMetadata((metadata) => ({
            ...metadata,
            ...(projectPath ? { projectPath } : {}),
            ...(backfillLastMessageId ? { backfillCursor: backfillLastMessageId } : {}),
            ...(mirrorPoints
                ? { conversationHistoryPoints: { ...metadata?.conversationHistoryPoints, ...mirrorPoints } }
                : {}),
            capabilities: {
                ...metadata?.capabilities,
                conversationHistory: {
                    forkCurrent: true,
                    forkAtMessage: true,
                    rewindToMessage: true,
                },
            },
        }));

        // Phone-driven model/permission/effort changes: hub persists the RPC
        // `applied` response, so every requested key must come back applied —
        // the shared factory builds `applied`; onApply pushes the wire calls.
        registerSessionConfigRpc<PermissionMode>({
            rpcHandlerManager: session.client.rpcHandlerManager,
            flavor: 'zcode',
            modelMode: 'nullable',
            modelReasoningEffortMode: 'ignore',
            effortMode: 'nullable',
            appliedFallback: () => ({
                permissionMode: session.getPermissionMode() ?? undefined,
                model: session.getModel() ?? null,
                effort: session.getEffort() ?? null,
            }),
            onApply: async (next) => {
                if (next.permissionMode !== undefined) {
                    await backend.setConfigOption(zcodeSessionId, 'mode', next.permissionMode);
                    session.setPermissionMode(next.permissionMode);
                }
                if (next.model !== undefined) {
                    if (next.model) await backend.setModel(zcodeSessionId, next.model);
                    session.setModel(next.model);
                }
                if (next.effort !== undefined) {
                    if (next.effort) await backend.setConfigOption(zcodeSessionId, 'thoughtLevel', next.effort);
                    session.setEffort(next.effort);
                }
                session.pushKeepAlive();
            },
        });

        // Session-scoped model discovery for the phone picker (backend state
        // cache: seeded from resume settings, kept fresh by `state.updated`).
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ListZcodeModels, async () => {
            const modelsMeta = backend.getSessionModelsMetadata(zcodeSessionId);
            const thought = backend.getThoughtLevelConfigOption(zcodeSessionId);
            return {
                success: true,
                availableModels: (modelsMeta?.availableModels ?? []).map((m) => ({
                    modelId: m.modelId,
                    name: m.name ?? m.modelId,
                })),
                currentModelId: modelsMeta?.currentModelId ?? null,
                currentMode: backend.getCurrentMode() ?? null,
                thoughtLevel: thought
                    ? {
                        current: thought.currentValue ?? null,
                        options: (thought.options ?? []).map((o) => ({ value: o.value, label: o.name })),
                    }
                    : null,
            };
        });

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

        this.registerSteerHandler(session);
        this.registerForkHandlers(session);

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
            this.activeModeHash = zcodeBatchModeHash(batch.mode);
            // A fork landing between turns moves the native session pointer
            // (the ForkConversation handler updates this.zcodeSessionId); the
            // next prompt must target the forked session, not the stale local.
            if (this.zcodeSessionId) zcodeSessionId = this.zcodeSessionId;
            messageBuffer.addMessage(batch.message, 'user');

            // `/compact` special command → native `session/compact` instead of a
            // model prompt (the runtime runs the compaction turn itself).
            // `/goal …` → native `session/goal` (G1).
            const special = parseSpecialCommand(batch.message);
            const goalCmd = parseGoalCommand(batch.message);
            const promptContent: PromptContent[] = [{ type: 'text', text: batch.message }];
            session.onThinkingChange(true);
            const steerSignal = this.abortController.signal;
            this.steerTarget = { modeHash: this.activeModeHash, signal: steerSignal };
            this.setSteeringActive(true);

            try {
                if (goalCmd) {
                    await this.runGoalTurn(zcodeSessionId, goalCmd);
                } else if (special.type === 'compact') {
                    await this.runCompactTurn(zcodeSessionId, special.originalMessage ?? batch.message);
                } else {
                    // Boundary index: map this batch's hub localIds to the
                    // user_prompt message the turn creates (fork-at-message).
                    const localIds = batch.items
                        .map((item) => item.localId)
                        .filter((id): id is string => typeof id === 'string' && id.length > 0);
                    backend.noteBoundarySend(localIds);
                    // C14: mark each own-turn user prompt as a fork/rewind
                    // boundary (conversationHistoryPoints) so the web thread
                    // renders fork/rewind actions on it. Desktop-surface turns
                    // arrive without a hub localId (native position fidelity)
                    // and are not point-marked.
                    if (localIds.length > 0) {
                        session.client.updateMetadata((metadata) => ({
                            ...metadata,
                            conversationHistoryPoints: {
                                ...metadata?.conversationHistoryPoints,
                                ...Object.fromEntries(localIds.map((id) => [id, true as const])),
                            },
                        }));
                    }
                    await backend.prompt(zcodeSessionId, promptContent, (message: AgentMessage) => {
                        this.handleAgentMessage(message);
                    });
                }
            } catch (error) {
                if (this.shouldExit) break;
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.warn('[zcode-remote] prompt failed', { message: errorMessage });
                session.sendSessionEvent({ type: 'message', message: `ZCode prompt failed: ${errorMessage}` });
                messageBuffer.addMessage(`ZCode prompt failed: ${errorMessage}`, 'status');
            } finally {
                this.steerTarget = null;
                this.activeModeHash = null;
                this.setSteeringActive(false);
                session.onThinkingChange(false);
                await this.permissionHandler?.cancelAll('Prompt finished');
                await backend.syncTurnBoundaries(zcodeSessionId).catch((error) => {
                    logger.debug('[zcode-remote] boundary sync failed', error);
                });
                // First own turn settled: this process is now a runtime
                // participant, so push fan-out covers BOTH surfaces (probe
                // precedent: bd4fe4b0 mirrored desktop turns after running
                // one). Pull mirroring would double-emit — retire it.
                this.ownTurnsCompleted++;
                await this.recordTurnUsage(zcodeSessionId);
                await this.recordSubagentDigest(zcodeSessionId);
                await this.recordGoalState(zcodeSessionId);
                if (session.queue.size() === 0 && !this.shouldExit) sendReady();
            }
        }
    }

    private async disconnectBackend(): Promise<void> {
        this.disconnectPromise ??= this.backend?.disconnect();
        await this.disconnectPromise;
    }

    protected async cleanup(): Promise<void> {
        this.stopMirrorLoop();
        this.clearAbortHandlers(this.session.client.rpcHandlerManager);
        // Chain-1 guard (2026-12-12 interruption forensics): disconnecting the
        // backend makes the app-server tear the session down (`session/stop`),
        // cancelling any in-flight turn ("Turn was cancelled." → turn.failed).
        // The server-side hadActivePrompt flag only mirrors activeAbortController,
        // so tool-phase turns slip through it. Give a live turn a bounded chance
        // to finish first; zcode-attach-restart.sh probes the same state one
        // level up before it even sends the kill.
        await this.waitTurnIdleForCleanup();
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

    /**
     * Bounded idle-wait for cleanup(): polls the backend's turn state (fed by
     * turn events, including turns started on other surfaces via steer
     * envelopes) and returns once idle or the deadline passes. Never throws —
     * shutdown stays bounded even if the check misbehaves.
     */
    private async waitTurnIdleForCleanup(): Promise<void> {
        try {
            if (!this.backend?.isTurnActive()) return;
            logger.info(
                `[zcode-remote] cleanup: turn in flight — waiting up to ${CLEANUP_TURN_IDLE_WAIT_MS / 1000}s for it to finish`,
            );
            const deadline = Date.now() + CLEANUP_TURN_IDLE_WAIT_MS;
            while (this.backend.isTurnActive() && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
            if (this.backend.isTurnActive()) {
                logger.warn(
                    '[zcode-remote] cleanup: turn still active after wait — proceeding; the in-flight turn will be cancelled',
                );
            }
        } catch (error) {
            logger.debug('[zcode-remote] cleanup: idle-wait check failed', error);
        }
    }

    /**
     * Full-history backfill: converts every user-visible resume-snapshot
     * record into wire messages and emits them in chunks. The hub-metadata
     * `backfillCursor` makes re-attaches (handoff bounce, restart) idempotent
     * — messages up to the cursor were already persisted by a previous
     * launcher instance of the same hub session.
     */
    private async emitBackfill(session: ZcodeSession, backend: ZCodeSdkBackend): Promise<string | undefined> {
        const messages = convertRecordsToWire(backend.getResumeRecords());
        let start = 0;
        const cursor = (session.client.getMetadata() as { backfillCursor?: unknown } | null)?.backfillCursor;
        const cursorIdx = typeof cursor === 'string' ? messages.findIndex(m => m.messageId === cursor) : -2;
        if (cursorIdx >= 0) start = cursorIdx + 1;
        // shortcut: backfill cursor-resolution trace (total/cursor/start/emit) —
        // cheap once-per-launch line that makes a re-emit duplicate regression
        // (F6) visible in the log; drop if it ever gets noisy.
        logger.info(`[zcode-remote] backfill: total=${messages.length} cursor=${typeof cursor === 'string' ? cursor.slice(0, 24) : String(cursor)} cursorIdx=${cursorIdx} start=${start} emit=${messages.length - start}`);
        for (let i = start; i < messages.length; i += BACKFILL_CHUNK_SIZE) {
            for (const m of messages.slice(i, i + BACKFILL_CHUNK_SIZE)) {
                this.emitWireMessage(session, m);
                this.emittedMessageIds.add(m.messageId);
            }
            if (i + BACKFILL_CHUNK_SIZE < messages.length) {
                await new Promise(resolve => setTimeout(resolve, BACKFILL_CHUNK_DELAY_MS));
            }
        }
        const last = messages[messages.length - 1];
        this.mirrorCursorMessageId = last?.messageId ?? this.mirrorCursorMessageId;
        this.mirrorCursorSeq = backend.getResumeEventSeq() ?? this.mirrorCursorSeq;
        // The cursor write is merged into the caller's single updateMetadata
        // (projectPath + backfillCursor) — separate writes race the client's
        // metadata state and clobber each other.
        return last?.messageId;
    }

    /** Emit one converted native record to the hub (backfill + mirror share it). */
    private emitWireMessage(session: ZcodeSession, m: BackfillMessage): void {
        if (m.role === 'user') {
            const first = m.messages[0];
            if (first?.type === 'message') {
                // F3: emit with localId = the native messageId so desktop-origin
                // turns get fork/rewind points. The web thread's lookup
                // (conversationHistoryPoints[localId]) and the fork RPC
                // (findBoundaryMessageId) then resolve via the mirror boundary
                // index — no own-turn noteBoundarySend needed. Tradeoff: the hub
                // defers invoked_at to the consume ack (= now) instead of stamping
                // createdAt, but the mirror emits in native order so display
                // position is preserved.
                session.client.sendUserMessage(first.message, undefined, m.messageId, m.createdAt);
                this.backend?.noteMirrorBoundary(m.messageId);
                this.pendingMirrorPoints.add(m.messageId);
            }
            return;
        }
        for (const wire of m.messages) {
            switch (wire.type) {
                case 'message':
                    session.client.sendAgentMessage({ type: 'message', message: wire.message }, undefined, m.createdAt);
                    break;
                case 'reasoning':
                    session.client.sendAgentMessage({ type: 'reasoning', message: wire.message, id: wire.id }, undefined, m.createdAt);
                    break;
                case 'tool-call':
                    session.client.sendAgentMessage({
                        type: 'tool-call',
                        name: wire.name,
                        callId: wire.callId,
                        input: wire.input,
                        ...(wire.status !== undefined ? { status: wire.status } : {}),
                        ...(wire.nativeTitle !== undefined ? { nativeTitle: wire.nativeTitle } : {}),
                    }, undefined, m.createdAt);
                    break;
                case 'tool-call-result':
                    session.client.sendAgentMessage({ type: 'tool-call-result', callId: wire.callId, output: wire.output, is_error: wire.is_error }, undefined, m.createdAt);
                    break;
                case 'system':
                    session.client.sendAgentMessage({ type: 'system', subtype: wire.subtype, compactMetadata: wire.compactMetadata }, undefined, m.createdAt);
                    break;
            }
        }
    }

    /**
     * F3: flush accumulated mirror user-message boundaries into the session's
     * conversationHistoryPoints metadata (one merged write). The backfill's
     * points merge into the launch updateMetadata; the mirror loop calls this
     * per batch. Idempotent — pendingMirrorPoints is cleared on flush.
     */
    private flushMirrorPoints(session: ZcodeSession): void {
        if (this.pendingMirrorPoints.size === 0) return;
        const points = Object.fromEntries([...this.pendingMirrorPoints].map((id) => [id, true as const]));
        this.pendingMirrorPoints.clear();
        session.client.updateMetadata((metadata) => ({
            ...metadata,
            conversationHistoryPoints: { ...metadata?.conversationHistoryPoints, ...points },
        }));
    }

    /**
     * Mirror pull loop for FOREIGN-surface turns: a subscribe-only process
     * never receives push fan-out (probe-verified 2026-12-11), so pull
     * messages (afterMessageId cursor) and events (afterSeq cursor)
     * incrementally. User messages mirror only from desktop origin; assistant
     * messages parented to an own prompt are skipped (push emitted them).
     */
    private startMirrorLoop(session: ZcodeSession, backend: ZCodeSdkBackend, sessionId: string): void {
        this.stopMirrorLoop();
        const tick = (): void => {
            this.mirrorTimer = null;
            if (this.shouldExit || this.shutdownRequested || this.mirrorBusy) return;
            // Bootstrap-only mirror: after the first own turn, push fan-out
            // takes over and pulling the same content would double-emit.
            if (this.ownTurnsCompleted > 0) return;
            this.mirrorBusy = true;
            const run = async (): Promise<void> => {
                try {
                    const records = await backend.pullMessages(sessionId, this.mirrorCursorMessageId, 100);
                    let emitted = 0;
                    for (const record of records) {
                        const recordId = typeof record.info?.messageId === 'string' ? record.info.messageId : undefined;
                        if (!recordId) continue;
                        // Records are created incrementally while the model
                        // streams (probe-verified: a 2s-old record carried only
                        // the step skeleton — emitting it lost its text forever).
                        // A record is FINALIZED once its parts hash is identical
                        // across two consecutive pulls; the cursor only advances
                        // on finalized records, so streaming ones are re-checked.
                        const hash = JSON.stringify(record.parts ?? []);
                        if (this.mirrorPending.get(recordId) !== hash) {
                            this.mirrorPending.set(recordId, hash);
                            continue;
                        }
                        this.mirrorPending.delete(recordId);
                        this.mirrorCursorMessageId = recordId;
                        const m = convertRecordToWire(record as ZCodeMessageRecord);
                        if (!m?.messageId) continue; // reminders/injections: advance, emit nothing
                        if (this.emittedMessageIds.has(m.messageId)) continue;
                        if (m.role === 'user' && m.inputOrigin !== 'desktop') continue;
                        if (m.role === 'assistant' && m.parentMessageId && this.ownPromptMessageIds.has(m.parentMessageId)) continue;
                        this.emitWireMessage(session, m);
                        this.emittedMessageIds.add(m.messageId);
                        emitted++;
                    }
                    // F3: mark this batch's mirrored user-message fork points.
                    this.flushMirrorPoints(session);
                    const events = await backend.pullEvents(sessionId, this.mirrorCursorSeq, 100);
                    for (const e of events) {
                        const seq = typeof e.seq === 'number' ? e.seq : undefined;
                        if (seq !== undefined) this.mirrorCursorSeq = Math.max(this.mirrorCursorSeq ?? 0, seq);
                        const payload = e.payload as { type?: unknown; title?: unknown } | undefined;
                        if (payload?.type === 'session.titleUpdated' && typeof payload.title === 'string') {
                            this.applyNativeTitle(payload.title);
                        }
                    }
                    logger.debug(`[zcode-remote] mirror tick: pulled=${records.length} emitted=${emitted} events=${events.length} cursor=${(this.mirrorCursorMessageId ?? '-').slice(0, 20)}`);
                } catch (error) {
                    if (!this.shouldExit) logger.debug('[zcode-remote] mirror pull failed', error);
                } finally {
                    this.mirrorBusy = false;
                }
            };
            void run().then(() => {
                if (this.shouldExit || this.shutdownRequested) return;
                const delay = backend.isTurnActive() ? MIRROR_TICK_ACTIVE_MS : MIRROR_TICK_IDLE_MS;
                this.mirrorTimer = setTimeout(tick, delay);
                this.mirrorTimer.unref?.();
            });
        };
        // First tick is a quick catch-up after the backfill burst.
        this.mirrorTimer = setTimeout(tick, 500);
        this.mirrorTimer.unref?.();
    }

    private stopMirrorLoop(): void {
        if (this.mirrorTimer) {
            clearTimeout(this.mirrorTimer);
            this.mirrorTimer = null;
        }
    }

    /**
     * Mirror a native ZCode title into hub metadata (ACP convention: never
     * overwrite a user `name`, a title lock, or a manual MCP title) and note
     * it in the TUI buffer. Deduped against the last applied title.
     */
    private applyNativeTitle(title: string): void {
        if (!title || title === this.lastTitle) return;
        this.lastTitle = title;
        this.session.client.updateMetadata((metadata) => {
            if (metadata.name?.trim() || metadata.titleLocked || metadata.acpManualTitle) return metadata;
            return { ...metadata, summary: { text: title, updatedAt: Date.now() } };
        });
        this.messageBuffer.addMessage(`[TITLE] ${title}`, 'system');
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
                // F2 fallback: turn-summary usage may carry context fields on some
                // providers. recordTurnUsage's session/read projection is the primary
                // source; this only fills the fields when the summary does.
                if (typeof message.contextTokens === 'number') this.latestContextTokens = message.contextTokens;
                if (typeof message.contextWindow === 'number') this.latestContextWindow = message.contextWindow;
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
        const backend = this.backend;
        // Cancel the in-flight prompt BEFORE unblocking the loop: this abort
        // releases runMainLoop, whose start() finally runs cleanup →
        // disconnectBackend → transport.rejectAll. A cancelPrompt still in
        // flight at that point rejects with "ZCode backend disconnected", and
        // on the ink space-switch path (fire-and-forget onSwitchToLocal)
        // surfaces as an unhandledRejection that crashes the runner before the
        // TUI child ever renders (P5-e E2E finding).
        if (backend && this.zcodeSessionId) {
            await backend.cancelPrompt(this.zcodeSessionId);
        }
        if (leavingRemote) {
            this.abortController.abort();
            this.abortController = new AbortController();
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
        // The UI path calls this fire-and-forget; a rejected teardown
        // (e.g. cancelPrompt racing disconnect's rejectAll) must not become
        // an unhandledRejection.
        try {
            await this.requestExit('exit', () => this.handleAbort(true));
        } catch (error) {
            logger.debug('[zcode-remote] exit teardown rejected', error);
        }
    }

    private async handleSwitchRequest(): Promise<void> {
        try {
            await this.requestExit('switch', () => this.handleAbort(true));
        } catch (error) {
            logger.debug('[zcode-remote] switch teardown rejected', error);
        }
    }

    // -------------------------------------------------------------------------
    // P6: steering / fork / compact / usage
    // -------------------------------------------------------------------------

    /**
     * Per-message steer from the waiting queue (web "Steer" button). ZCode
     * Protocol v1 has no wire steer request — the runtime's `steerTurn` is
     * host-IPC-only and `session/send` mid-turn is rejected `-32010`
     * (probe-verified) — so delivery attempts the send and a rejection restores
     * the reservation: the row then delivers as the next turn. A steer really
     * lands when the active turn was started by another surface (desktop/TUI
     * sharing the session store). Mirrors claudeRemoteLauncher's reservation
     * flow minus the async TUI pickup settlement.
     */
    private registerSteerHandler(session: ZcodeSession): void {
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.SteerQueuedMessage,
            async (payload: unknown) => {
                const localId = typeof (payload as { localId?: unknown } | null)?.localId === 'string'
                    ? (payload as { localId: string }).localId
                    : '';
                if (!localId) {
                    return { steered: false, error: 'Missing localId' };
                }
                // A Hub follow-up default (not the user's Steer button) must
                // never dismiss an approval or question the user still owes.
                const automatic = (payload as { automatic?: unknown }).automatic === true;
                const active = this.steerTarget;
                if (!active || active.signal.aborted) {
                    return { steered: false, error: 'No active steerable turn' };
                }
                const taken = session.queue.takeByLocalId(localId);
                if (!taken) {
                    return { steered: false, error: 'Message not in queue' };
                }
                if (taken.item.isolate || parseSpecialCommand(taken.item.message).type !== null || parseGoalCommand(taken.item.message) !== null) {
                    session.queue.restoreReservation(taken);
                    return { steered: false, error: 'Control commands cannot be steered' };
                }
                if (taken.item.modeHash !== active.modeHash) {
                    session.queue.restoreReservation(taken);
                    return { steered: false, error: 'Queued message mode differs from the active turn' };
                }
                if (!session.queue.beginReservationDispatch(taken)) {
                    return { steered: false, error: 'Steer cancelled' };
                }
                const dispatchStatePersisted = await session.client.setSteerDeliveryState([localId], 'dispatching');
                if (!dispatchStatePersisted) {
                    session.queue.markReservationIndeterminate(taken);
                    session.client.emitSteerIndeterminate([localId]);
                    return { steered: false, error: 'Steer state is indeterminate' };
                }
                const restoreQueuedReservation = async (): Promise<boolean> => {
                    if (!taken.originIndeterminate) {
                        const persisted = await session.client.setSteerDeliveryState([localId], 'queued');
                        if (!persisted) {
                            session.queue.markReservationIndeterminate(taken);
                            session.client.emitSteerIndeterminate([localId]);
                            return false;
                        }
                    }
                    if (taken.state !== 'dispatching' || !session.queue.restoreReservation(taken)) {
                        session.client.emitSteerIndeterminate([localId]);
                        return false;
                    }
                    return true;
                };
                if (taken.state !== 'dispatching') {
                    session.client.emitSteerIndeterminate([localId]);
                    return { steered: false, error: 'Steer cancelled' };
                }
                if (this.steerTarget !== active || active.signal.aborted) {
                    await restoreQueuedReservation();
                    return { steered: false, error: 'Active turn changed' };
                }
                if (automatic && this.permissionHandler?.hasPendingRequests()) {
                    await restoreQueuedReservation();
                    return { steered: false, error: 'A decision is pending' };
                }
                const backend = this.backend;
                const zcodeSessionId = this.zcodeSessionId;
                if (!backend || !zcodeSessionId) {
                    await restoreQueuedReservation();
                    return { steered: false, error: 'No active ZCode session' };
                }
                session.client.notePendingHubPromptEcho(taken.item.message, [localId]);
                const delivery = await backend.steerTurn(zcodeSessionId, taken.item.message);
                if (!delivery.steered) {
                    session.client.discardPendingHubPromptEcho(localId);
                    await restoreQueuedReservation();
                    return { steered: false, error: delivery.reason ?? 'Steer rejected' };
                }
                session.queue.commitReservation(taken);
                this.messageBuffer.addMessage(taken.item.message, 'user');
                session.client.emitMessagesConsumed([localId], { steered: true });
                return { steered: true };
            },
        );
    }

    /**
     * Fork + boundary preview. v1 forks from the latest checkpoint (message-level
     * boundaries need a hub localId → ZCode message mapping the flavor doesn't
     * have yet). The forked session materializes on the same app-server; the
     * loop's next prompt targets it via this.zcodeSessionId, and onSessionFound
     * syncs the hub metadata — the same path a cold-eviction recreation takes.
     */
    private registerForkHandlers(session: ZcodeSession): void {
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.ForkConversation, async (raw: unknown) => {
            const parsed = (raw ?? {}) as { messageLocalId?: unknown; latestCompleted?: unknown; lastTurnId?: unknown };
            const backend = this.backend;
            const currentSessionId = this.zcodeSessionId;
            if (!backend || !currentSessionId) throw new Error('No active ZCode session to fork');
            if (this.steerTarget) throw new Error('Session is busy');
            // Message-level boundary: fork at the user_prompt message this
            // localId's turn created (boundary index). Unmapped ids fall back
            // to the latest checkpoint.
            let target;
            if (typeof parsed.messageLocalId === 'string' && parsed.messageLocalId && !parsed.latestCompleted) {
                const messageId = backend.findBoundaryMessageId(parsed.messageLocalId);
                if (messageId) {
                    target = { kind: 'message' as const, messageId };
                    logger.debug(`[zcode-remote] Fork boundary ${parsed.messageLocalId} → ${messageId}`);
                } else {
                    logger.debug('[zcode-remote] no boundary mapping for messageLocalId; forking from latest checkpoint');
                }
            }
            const result = await backend.forkSession(currentSessionId, target);
            if (!result.forkedSessionId) throw new Error('Fork returned no forkedSessionId');
            logger.debug(`[zcode-remote] Forked ${currentSessionId} → ${result.forkedSessionId}`);
            this.zcodeSessionId = result.forkedSessionId;
            session.onSessionFound(result.forkedSessionId);
            this.messageBuffer.addMessage(
                ` [FORK] ${target?.kind === 'message' ? `Forked at message ${target.messageId.slice(0, 18)}…` : `Forked from checkpoint ${result.targetCheckpointId ?? 'latest'}`}`,
                'system',
            );
            return {
                nativeSessionId: result.forkedSessionId,
                sessionId: session.sessionId,
                ...(result.targetCheckpointId ? { targetCheckpointId: result.targetCheckpointId } : {}),
                ...(result.targetMessageId ? { targetMessageId: result.targetMessageId } : {}),
            };
        });

        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.PreviewForkBoundary, async (raw: unknown) => {
            const parsed = (raw ?? {}) as { mode?: unknown; messageLocalId?: unknown };
            const backend = this.backend;
            if (parsed.mode === 'message' && typeof parsed.messageLocalId === 'string' && parsed.messageLocalId && backend) {
                const messageId = backend.findBoundaryMessageId(parsed.messageLocalId);
                if (messageId) return { cutBeforeLocalId: parsed.messageLocalId };
                // Unmapped boundary: the confirm would fall back to the latest
                // checkpoint — preview honestly without a pin.
            }
            return {};
        });

        // G2 rewind: ZCode has no in-place wire rewind — the codex precedent
        // is "fork at the message instead". The hub truncates the transcript
        // from the boundary localId; the native session re-points to the
        // boundary fork. An unmapped boundary answers
        // `ambiguous_native_boundary_fork_safe`, which the web turns into the
        // fork dialog at the same boundary.
        session.client.rpcHandlerManager.registerHandler(RPC_METHODS.RewindConversation, async (raw: unknown) => {
            const parsed = (raw ?? {}) as { messageLocalId?: unknown };
            const backend = this.backend;
            const currentSessionId = this.zcodeSessionId;
            const messageLocalId = typeof parsed.messageLocalId === 'string' ? parsed.messageLocalId : '';
            if (!messageLocalId) {
                return { success: false as const, error: 'Rewind requires a message boundary', outcome: 'rejected' as const };
            }
            if (!backend || !currentSessionId) {
                return { success: false as const, error: 'No active ZCode session', outcome: 'rejected' as const };
            }
            if (this.steerTarget) {
                return { success: false as const, error: 'Session is busy', outcome: 'rejected' as const };
            }
            const messageId = backend.findBoundaryMessageId(messageLocalId);
            if (!messageId) {
                return {
                    success: false as const,
                    error: 'No native history point for this message',
                    code: 'ambiguous_native_boundary_fork_safe' as const,
                    outcome: 'rejected' as const,
                };
            }
            const result = await backend.forkSession(currentSessionId, { kind: 'message', messageId });
            if (!result.forkedSessionId) {
                return { success: false as const, error: 'Fork returned no forkedSessionId', outcome: 'rejected' as const };
            }
            logger.debug(`[zcode-remote] Rewound at ${messageLocalId} → fork ${result.forkedSessionId}`);
            this.zcodeSessionId = result.forkedSessionId;
            session.onSessionFound(result.forkedSessionId);
            this.messageBuffer.addMessage('[REWIND] Session rewound at message boundary', 'system');
            return { success: true as const, truncateFromLocalId: messageLocalId };
        });
    }

    /** `/compact` special command → native `session/compact`. */
    private async runCompactTurn(sessionId: string, originalMessage: string): Promise<void> {
        const backend = this.backend;
        if (!backend) throw new Error('ZCode backend not running');
        const instructions = originalMessage.replace(/^\s*\/compact\b/i, '').trim() || undefined;
        logger.debug(`[zcode-remote] Compacting session ${sessionId}${instructions ? ` with instructions: ${instructions}` : ''}`);
        const result = await backend.compactSession(sessionId, instructions);
        const alreadyRunning = result.compact?.state === 'already_running';
        this.messageBuffer.addMessage(
            alreadyRunning ? '[COMPACT] Compaction already running' : '[COMPACT] Context compacted',
            'system',
        );
        this.session.sendSessionEvent({
            type: 'message',
            message: alreadyRunning ? 'Compaction is already running for this session.' : 'Context compacted.',
        });
    }

    // -------------------------------------------------------------------------
    // G1: goal mode
    // -------------------------------------------------------------------------

    /**
     * `/goal …` chat command → native `session/goal`. `set`/`replace` start a
     * goal control turn (probe-verified `startedTurn`); the loop waits for it
     * before the next dequeue so a following `session/send` doesn't collide
     * with the -32010 wire guard. Goal state is diff-emitted to the hub as
     * `thread_goal_updated`/`thread_goal_cleared` agent messages — the web's
     * SessionStatusPanel goal section consumes exactly those events.
     */
    private async runGoalTurn(
        sessionId: string,
        cmd: { action: 'show' | 'set' | 'replace' | 'clear' | 'pause' | 'resume'; objective?: string },
    ): Promise<void> {
        const backend = this.backend;
        if (!backend) throw new Error('ZCode backend not running');
        logger.debug(`[zcode-remote] /goal ${cmd.action}${cmd.objective ? `: ${cmd.objective}` : ''}`);

        if (cmd.action === 'show') {
            const view = await backend.getGoal(sessionId);
            if (view.busy) {
                this.messageBuffer.addMessage('[GOAL] A turn is running; goal read deferred to the next poll', 'system');
                return;
            }
            this.messageBuffer.addMessage(
                view.target
                    ? `[GOAL] ${view.target.objective ?? '(untitled)'} · ${mapGoalStatus(view.target.status)}`
                    : '[GOAL] No goal is set',
                'system',
            );
            await this.emitGoalState(sessionId, view.target);
            return;
        }

        const result = cmd.action === 'set'
            ? await backend.setGoal(sessionId, cmd.objective ?? '')
            : cmd.action === 'replace'
                ? await backend.replaceGoal(sessionId, cmd.objective ?? '')
                : cmd.action === 'clear'
                    ? await backend.clearGoal(sessionId)
                    : cmd.action === 'pause'
                        ? await backend.pauseGoal(sessionId)
                        : await backend.resumeGoal(sessionId);

        this.messageBuffer.addMessage(result.response?.split('\n')[0]?.trim() || `[GOAL] ${cmd.action}`, 'system');
        await this.emitGoalState(sessionId, extractGoalTarget(result));

        if (result.startedTurn) {
            await this.waitForTurnEnd();
            // The control turn may have moved usage/time state — re-poll.
            await this.recordGoalState(sessionId);
        }
    }

    /** Wait for a backend-observed turn (e.g. a goal control turn) to finish. */
    private async waitForTurnEnd(budgetMs = 300_000): Promise<void> {
        const backend = this.backend;
        if (!backend) return;
        const t0 = Date.now();
        // Phase 1: the turn-started operation event should arrive shortly.
        while (Date.now() - t0 < 8_000 && !backend.isTurnActive()) {
            await new Promise((resolve) => setTimeout(resolve, 250));
        }
        // Phase 2: wait for the turn to end, tolerating short gaps between
        // chained goal-continuation turns (probe-verified: turn-completed can
        // be followed by another turn-started a second later).
        const t1 = Date.now();
        let idleMs = 0;
        while (Date.now() - t1 < budgetMs) {
            if (backend.isTurnActive()) {
                idleMs = 0;
            } else {
                idleMs += 500;
                if (idleMs >= 3_000) break;
            }
            await new Promise((resolve) => setTimeout(resolve, 500));
        }
    }

    /** Diff-emitted goal state for the web SessionStatusPanel. */
    private async emitGoalState(sessionId: string, target: ZCodeGoalTarget | null): Promise<void> {
        if (!target || typeof target.objective !== 'string' || !target.objective) {
            if (this.lastGoalEmitJson !== null) {
                this.lastGoalEmitJson = null;
                this.session.client.sendAgentMessage({ type: 'thread_goal_cleared', thread_id: sessionId });
            }
            return;
        }
        const goal = {
            threadId: String(target.sessionId ?? sessionId),
            objective: target.objective,
            status: mapGoalStatus(target.status),
            ...(typeof target.tokenBudget === 'number' ? { tokenBudget: target.tokenBudget } : {}),
            tokensUsed: typeof target.tokensUsed === 'number' ? target.tokensUsed : 0,
            timeUsedSeconds: typeof target.timeUsedSeconds === 'number' ? target.timeUsedSeconds : 0,
            createdAt: typeof target.createdAt === 'number' ? target.createdAt : 0,
            updatedAt: typeof target.updatedAt === 'number' ? target.updatedAt : 0,
        };
        const json = JSON.stringify(goal);
        if (json === this.lastGoalEmitJson) return;
        this.lastGoalEmitJson = json;
        this.session.client.sendAgentMessage({ type: 'thread_goal_updated', thread_id: sessionId, goal });
    }

    /** Post-turn goal poll (busy-guarded: a running turn defers to the next poll). */
    private async recordGoalState(sessionId: string | null): Promise<void> {
        const backend = this.backend;
        if (!backend || !sessionId) return;
        try {
            const view = await backend.getGoal(sessionId);
            if (view.busy) return;
            await this.emitGoalState(sessionId, view.target);
        } catch (error) {
            logger.debug('[zcode-remote] goal poll failed', error);
        }
    }

    private setSteeringActive(active: boolean): void {
        try {
            this.session.client.updateAgentState((state) => ({ ...state, steeringActive: active }));
        } catch (error) {
            logger.debug('[zcode-remote] steeringActive state update failed', error);
        }
    }

    /**
     * Cumulative `session/usage` after every turn:
     *  1. display-only status line (TUI buffer);
     *  2. a `token_count` usage message → the hub usageService folds it into
     *     settings/usage. `info.total` is the cumulative snapshot (diffed per
     *     stream, so a missed emission only delays a turn's usage until the
     *     next one); `info.last` is the per-turn delta for the context bar.
     * `model` is deliberately absent from the payload: its presence flips the
     * input-token semantics to includes-cache, but ZCode reports the Anthropic
     * shape (inputTokens excludes cache reads), so the byModel bucket falls
     * back to the session's model instead.
     */
    private async recordTurnUsage(sessionId: string | null): Promise<void> {
        const backend = this.backend;
        if (!backend || !sessionId) return;
        try {
            const usage = await backend.getUsage(sessionId);
            if (typeof usage.totalTokens === 'number' && usage.totalTokens > 0) {
                this.messageBuffer.addMessage(
                    `[USAGE] ${usage.totalTokens} tokens total · ${usage.modelRequestCount ?? 0} model request(s)`,
                    'system',
                );
            }
            const total = {
                inputTokens: usage.inputTokens ?? 0,
                outputTokens: usage.outputTokens ?? 0,
                cacheReadTokens: usage.cacheReadTokens ?? 0,
                cacheCreationTokens: usage.cacheCreationTokens ?? 0,
            };
            if (total.inputTokens + total.outputTokens + total.cacheReadTokens + total.cacheCreationTokens > 0) {
                const prev = this.lastUsageSnapshot;
                const last = prev
                    ? {
                        inputTokens: Math.max(0, total.inputTokens - prev.inputTokens),
                        outputTokens: Math.max(0, total.outputTokens - prev.outputTokens),
                        cacheReadTokens: Math.max(0, total.cacheReadTokens - prev.cacheReadTokens),
                        cacheCreationTokens: Math.max(0, total.cacheCreationTokens - prev.cacheCreationTokens),
                    }
                    : total;
                this.lastUsageSnapshot = total;
                // F2: live context-window usage from the session projection
                // (session/read). contextUsed is stamped by usage events in the
                // live app-server (a fresh resume reports 0); guard >0 so a stale
                // 0 falls back to the web's cumulative-input heuristic instead of
                // pinning the context bar at zero.
                const ctx = await backend.readContextUsage(sessionId);
                if (ctx.contextUsed !== null && ctx.contextUsed > 0) this.latestContextTokens = ctx.contextUsed;
                if (ctx.contextWindow !== null && ctx.contextWindow > 0) this.latestContextWindow = ctx.contextWindow;
                this.session.client.sendAgentMessage(
                    {
                        type: 'token_count',
                        info: {
                            total,
                            last,
                            // F2: forward the live context-window usage read from the
                            // session projection so the web context bar shows the
                            // context size (not cumulative inputTokens).
                            ...(this.latestContextTokens !== null ? { contextTokens: this.latestContextTokens } : {}),
                            ...(this.latestContextWindow !== null ? { modelContextWindow: this.latestContextWindow } : {}),
                        },
                        // Self-describing input semantics (hapi.usage.v1): ZCode
                        // reports the cache-INCLUSIVE Anthropic shape — session/usage
                        // totalTokens === inputTokens + outputTokens exactly (cacheRead
                        // is a subset of inputTokens, not added on top). Declaring
                        // includes-cache keeps the hub summary's input/total aligned
                        // with the desktop instead of double-counting cacheRead.
                        usageSchema: 'hapi.usage.v1',
                        inputTokenSemantics: 'includes-cache',
                    },
                    undefined,
                    Date.now(),
                );
            }
        } catch (error) {
            logger.debug('[zcode-remote] post-turn usage query failed', error);
        }
    }

    /** `session/subagents` digest after every turn, diffed against the last one. */
    private async recordSubagentDigest(sessionId: string | null): Promise<void> {
        const backend = this.backend;
        if (!backend || !sessionId) return;
        try {
            const subagents = await backend.getSubagents(sessionId);
            const running = subagents.running?.length ?? 0;
            const ended = subagents.ended?.total ?? 0;
            const childSessionIds = subagents.childSessionIds ?? [];
            const digest = `${running}|${ended}|${childSessionIds.join(',')}`;
            if (digest === this.lastSubagentDigest) return;
            this.lastSubagentDigest = digest;
            if (running > 0 || ended > 0) {
                this.messageBuffer.addMessage(`[SUBAGENTS] ${running} running · ${ended} ended`, 'system');
            }
            // F4: structured subagent digest for the web StatusPanel — mirror of
            // thread_goal_updated (diff-gated above). The web normalizes it into
            // an event and buildSessionStatusData merges it with the Agent-tool
            // free-ride, so child sessions the tool blocks don't surface still
            // appear in the status panel.
            this.session.client.sendAgentMessage({
                type: 'subagents_updated',
                thread_id: sessionId,
                running,
                ended,
                childSessionIds,
            });
        } catch (error) {
            logger.debug('[zcode-remote] subagent digest failed', error);
        }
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