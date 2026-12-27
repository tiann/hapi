import { LocalPermissionBridge } from './utils/localPermissionBridge';
import { ApiClient, ApiSessionClient } from '@/lib';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { logger } from '@/ui/logger';
import { AgentSessionBase } from '@/agent/sessionBase';
import { appendClaudeSessionIdHistory, withNativeSessionId } from '@hapi/protocol';
import type { Metadata, SessionEffort, SessionModel } from '@/api/types';
import type { EnhancedMode } from './loop';
import type { PermissionMode } from './loop';
import type { LocalLaunchExitReason } from '@/agent/localLaunchPolicy';
import { decideClaudeSessionFound, resolveClaudeResumeGuardId, stripClaudeOneTimeResumeFlags } from './utils/claudeResumeGuard';

type LocalLaunchFailure = {
    message: string;
    exitReason: LocalLaunchExitReason;
};

export class Session extends AgentSessionBase<EnhancedMode> {
    readonly claudeEnvVars?: Record<string, string>;
    claudeArgs?: string[];
    startupResumeSessionAt?: string;
    readonly mcpServers: Record<string, any>;
    readonly allowedTools?: string[];
    readonly hookSettingsPath: string;
    /** Interactive TUI hooks: mode tracking and native-dialog permission bridge. */
    readonly localHookSettingsPath: string;
    readonly localPermissionBridge: LocalPermissionBridge;
    readonly startedBy: 'runner' | 'terminal';
    readonly startingMode: 'local' | 'remote';
    localLaunchFailure: LocalLaunchFailure | null = null;
    /** Model the local TUI runs, "[1m]" suffix intact: launch seed, then PostModelSwitch. */
    localContextModel: string | null = null;
    /** Set by the remote launcher: abort the current SDK attempt so the main
     * loop respawns Claude with fresh one-shot args (history RPC restarts). */
    requestRemoteRestart: (() => Promise<void>) | null = null;
    /** Set by the runner: called with the native prompt uuid when the launcher
     * hands a queued batch to the SDK (rewind branch proof). */
    onNativeInputSubmitted: ((nativePromptUuid: string) => void) | null = null;
    /** Set by the runner: called after a /clear-style reset discarded the
     * conversation, so a pending rewind intent pointing into it can be
     * cancelled. */
    onConversationReset: (() => void) | null = null;
    handleRemoteClearHook: ((sessionId: string) => boolean) | null = null;
    /** Epoch ms of the latest local UserPromptSubmit hook; older interrupt markers are stale. */
    localTurnStartedAt = 0;
    readonly beforeLocalLaunch?: () => Promise<boolean>;
    private nativeSkillNames = new Set<string>();
    private permissionModeListener: ((mode: PermissionMode) => void) | null = null;
    /**
     * Resume id we asked Claude to continue on this spawn. Cleared after the
     * first successful sessionFound adopt so later SessionStart events
     * (`/clear`, compact, …) can mint a new id without being treated as a
     * silent overwrite of the resume pointer (#1933).
     */
    private resumeGuardId: string | null;
    /**
     * Synchronous durable resume target. Prefer this over getMetadata() because
     * updateMetadata is async and can lag behind adopt /clear.
     */
    private durableResumeId: string | null = null;
    /**
     * Whether THIS spawn's final args requested `--fork-session`. Recorded at
     * armResumeGuard so a stale buffer flag cannot authorize adopting B after
     * deriveSpawnArgs already stripped the flag from the launch.
     */
    private spawnForkRequested = false;
    /**
     * Id announced by a fresh launch before its transcript exists.
     * Remote handoff of that id must start fresh instead of resume_unavailable.
     * `/clear` replacements are not marked: the next launch still resumes the
     * newly minted id once Claude has written it.
     */
    private unmaterializedFreshId: string | null = null;
    /** True until the first adopt of a launch that never requested a resume. */
    private awaitingFreshAdopt: boolean;

    constructor(opts: {
        api: ApiClient;
        client: ApiSessionClient;
        path: string;
        logPath: string;
        sessionId: string | null;
        claudeEnvVars?: Record<string, string>;
        claudeArgs?: string[];
        startupResumeSessionAt?: string;
        mcpServers: Record<string, any>;
        messageQueue: MessageQueue2<EnhancedMode>;
        onModeChange: (mode: 'local' | 'remote') => void;
        allowedTools?: string[];
        mode?: 'local' | 'remote';
        startedBy: 'runner' | 'terminal';
        startingMode: 'local' | 'remote';
        hookSettingsPath: string;
        localHookSettingsPath?: string;
        permissionMode?: PermissionMode;
        model?: SessionModel;
        effort?: SessionEffort;
        beforeLocalLaunch?: () => Promise<boolean>;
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
            sessionLabel: 'Session',
            sessionIdLabel: 'Claude Code',
            applySessionIdToMetadata: (metadata, sessionId, extras) => {
                // Keep rotated-away ids so a later resume by an older Claude id
                // still finds this HAPI session (hub resume-target-by-agent).
                const history = appendClaudeSessionIdHistory(
                    metadata.claudeSessionIdHistory,
                    metadata.claudeSessionId,
                    sessionId
                );
                const next = withNativeSessionId(metadata, 'claude', sessionId);
                const withHistory = history.length > 0 ? { ...next, claudeSessionIdHistory: history } : next;
                if (extras?.claudeAwaitingTranscript === true) {
                    return { ...withHistory, claudeAwaitingTranscript: true };
                }
                return omitClaudeAwaitingTranscript(withHistory);
            },
            permissionMode: opts.permissionMode,
            model: opts.model,
            effort: opts.effort
        });

        this.claudeEnvVars = opts.claudeEnvVars;
        this.claudeArgs = opts.claudeArgs;
        this.startupResumeSessionAt = opts.startupResumeSessionAt;
        this.mcpServers = opts.mcpServers;
        this.allowedTools = opts.allowedTools;
        this.hookSettingsPath = opts.hookSettingsPath;
        this.localHookSettingsPath = opts.localHookSettingsPath ?? opts.hookSettingsPath;
        this.localPermissionBridge = new LocalPermissionBridge(opts.client);
        this.startedBy = opts.startedBy;
        this.startingMode = opts.startingMode;
        this.beforeLocalLaunch = opts.beforeLocalLaunch;
        this.permissionMode = opts.permissionMode;
        this.model = opts.model;
        this.effort = opts.effort;
        this.resumeGuardId = resolveClaudeResumeGuardId(opts.sessionId, opts.claudeArgs);
        this.durableResumeId = resolveClaudeResumeGuardId(opts.sessionId, opts.claudeArgs);
        this.awaitingFreshAdopt = this.durableResumeId == null;
        const persisted = opts.client.getMetadata?.();
        if (
            typeof this.durableResumeId === 'string'
            && persisted?.claudeAwaitingTranscript === true
            && persisted.claudeSessionId === this.durableResumeId
        ) {
            this.unmaterializedFreshId = this.durableResumeId;
        }
    }

    /**
     * Adopt a Claude transcript id into durable metadata — unless we asked to
     * resume A on this spawn and Claude silently minted B (tiann/hapi#1933).
     * Launchers rearm the guard before each spawn from the ID actually passed
     * to Claude; a successful adopt / confirmed resume clears it so `/clear`
     * can mint a new id. Mismatch keeps the guard armed.
     */
    override onSessionFound = (sessionId: string, extras?: Partial<Metadata>): void => {
        const forkRequested = Boolean(extras?.forkedFrom) || this.spawnForkRequested;
        const decision = decideClaudeSessionFound({
            requestedId: this.resumeGuardId,
            reportedId: sessionId,
            forkRequested
        });
        if (decision.action === 'reject') {
            const message =
                `Claude resume mismatch: requested ${decision.requestedId} but Claude ` +
                `reported ${decision.reportedId}. Keeping the prior resume pointer; ` +
                `refusing to overwrite metadata.claudeSessionId. Reopen with an explicit ` +
                `fork if a new native transcript is intended.`;
            logger.warn(`[Session] ${message}`);
            this.client.sendSessionEvent({ type: 'message', message });
            // Local transport tails registered ids only — still notify listeners
            // so the live process is followed, without burning the durable pointer.
            // Keep resumeGuardId armed so a subsequent launch that reports B
            // again cannot write B into metadata.
            this.sessionId = decision.reportedId;
            this.persistRequestedResumePointer(decision.requestedId);
            this.notifySessionFoundListeners(decision.reportedId);
            return;
        }
        const freshMint = this.awaitingFreshAdopt && this.resumeGuardId == null;
        const keepAwaiting = freshMint || this.unmaterializedFreshId === decision.sessionId;
        this.unmaterializedFreshId = keepAwaiting ? decision.sessionId : null;
        this.commitSessionId(
            decision.sessionId,
            keepAwaiting ? { ...extras, claudeAwaitingTranscript: true } : extras
        );
        this.durableResumeId = decision.sessionId;
        this.resumeGuardId = null;
        this.awaitingFreshAdopt = false;
    };

    /** True when this id was minted on a fresh launch and may lack a transcript. */
    hasUnmaterializedFreshId = (sessionId: string | null | undefined): boolean => {
        return typeof sessionId === 'string'
            && sessionId.trim().length > 0
            && this.unmaterializedFreshId === sessionId.trim();
    };

    /**
     * The fresh id now has a usable transcript; later launches must resume it.
     * Does not drop pending-fork recovery: a source-transcript probe before
     * `--fork-session` is not evidence that the child transcript exists.
     */
    markFreshMaterialized = (): void => {
        const awaiting = this.unmaterializedFreshId != null
            || this.client.getMetadata?.()?.claudeAwaitingTranscript === true;
        this.unmaterializedFreshId = null;
        if (!awaiting) {
            return;
        }
        this.client.updateMetadata((current) => omitClaudeAwaitingTranscript(current));
    };

    /** Drop pending-fork recovery after the child transcript is verified, or on /clear. */
    clearPendingForkRecovery = (): void => {
        const metadata = this.client.getMetadata?.();
        if (
            metadata?.claudePendingForkSourceId === undefined
            && metadata?.claudePendingForkResumeAt === undefined
        ) {
            return;
        }
        this.client.updateMetadata((current) => omitClaudePendingFork(current));
    };

    /**
     * Resume probe verified `verifiedId` is on disk. Pending-fork recovery is
     * needed only while the CHILD's own transcript might still be missing —
     * so clear it here too, unless the verified id is the recorded fork
     * SOURCE (meaning the child still doesn't exist; this probe just found
     * what `--fork-session` is about to branch from). Without this, recovery
     * metadata only clears via {@link noteTranscriptMaterialized}'s own
     * write-confirmed path, which an idle wrapper waiting for input may never
     * reach even though the child transcript already verifiably exists —
     * leaving stale fields that, if that file later disappears, would
     * recreate a fresh fork and lose the child's real continuation instead of
     * correctly failing resume_unavailable.
     */
    noteResumeTranscriptFound = (verifiedId: string): void => {
        this.markFreshMaterialized();
        const pendingSource = this.client.getMetadata?.()?.claudePendingForkSourceId?.trim();
        const probedSource = typeof pendingSource === 'string'
            && pendingSource.length > 0
            && verifiedId.trim() === pendingSource;
        if (probedSource) {
            return;
        }
        this.clearPendingForkRecovery();
    };

    /**
     * First transcript write for a fresh mint or /clear replacement. Until this
     * runs, hub reopen must start without --resume if the wrapper has exited.
     * Scanner rows without a primary transcript id are not evidence: leftover
     * subagent files can still be importable after /clear.
     */
    noteTranscriptMaterialized = (transcriptId?: string | null): void => {
        const incoming = typeof transcriptId === 'string' ? transcriptId.trim() : '';
        if (incoming.length === 0) {
            return;
        }
        const expected = this.unmaterializedFreshId ?? this.getClaudeResumeSessionId() ?? this.sessionId;
        if (typeof expected === 'string' && expected.trim().length > 0 && incoming !== expected.trim()) {
            return;
        }
        this.markFreshMaterialized();
        this.clearPendingForkRecovery();
    };

    /**
     * Missing transcript of a never-materialized fresh id starts without
     * `--resume`. The next SessionStart is another unguarded mint.
     */
    beginUnmaterializedFreshStart = (forkRequested = false): void => {
        this.armResumeGuard(null, forkRequested);
        this.awaitingFreshAdopt = true;
    };

    /**
     * Durable Claude transcript id for the next `--resume` / SDK resume.
     * Backed by an in-memory pointer so async metadata ACK lag cannot resume
     * a stale A after adopt or /clear. After mismatch, live sessionId may
     * follow minted B for local transport while durableResumeId stays A.
     */
    getClaudeResumeSessionId = (): string | null => {
        if (typeof this.durableResumeId === 'string' && this.durableResumeId.trim().length > 0) {
            return this.durableResumeId.trim();
        }
        return null;
    };

    /**
     * Transcript whose turns can prove a rewind. After a resume mismatch the
     * live sessionId follows minted B, but the next launch still resumes A,
     * so proof binds to the durable pointer only. Production Session paths
     * (constructor, adopt, confirm, mismatch, /clear) never leave a live id
     * with durable unset.
     */
    getClaudeRewindProofSessionId = (): string | null => {
        return this.getClaudeResumeSessionId();
    };

    /**
     * Arm the mismatch guard from the resume id about to be passed to Claude.
     * Call immediately before each local/remote launch.
     */
    armResumeGuard = (requestedId: string | null, forkRequested = false): void => {
        this.resumeGuardId = typeof requestedId === 'string' && requestedId.trim().length > 0
            ? requestedId.trim()
            : null;
        this.spawnForkRequested = forkRequested === true;
    };

    /**
     * Argument-only `hapi claude --resume A` starts a HAPI row with no
     * `claudeSessionId`. On mismatch the live process is B, so persist A
     * before the wrapper exits or hub recovery can adopt B from message rows.
     */
    private persistRequestedResumePointer(requestedId: string): void {
        const current = this.client.getMetadata()?.claudeSessionId;
        if (typeof current === 'string' && current.trim().length > 0) {
            return;
        }
        this.durableResumeId = requestedId;
        this.client.updateMetadata((metadata) => {
            const existing = typeof metadata.claudeSessionId === 'string'
                ? metadata.claudeSessionId.trim()
                : '';
            if (existing) {
                return metadata;
            }
            return {
                ...metadata,
                claudeSessionId: requestedId
            };
        });
    }

    /**
     * Successful local `--resume A` often re-emits SessionStart with the same
     * id, so onSessionFound is skipped. Clear the mismatch guard anyway so a
     * later `/clear` can mint B.
     */
    confirmResumeSessionId = (sessionId: string): void => {
        if (this.resumeGuardId && this.resumeGuardId === sessionId) {
            this.resumeGuardId = null;
            this.durableResumeId = sessionId;
            logger.debug(`[Session] Resume confirmed for ${sessionId}; mismatch guard released`);
        }
    };

    setPermissionMode = (mode: PermissionMode): void => {
        this.permissionMode = mode;
        this.permissionModeListener?.(mode);
    };

    setPermissionModeListener = (listener: ((mode: PermissionMode) => void) | null): void => {
        this.permissionModeListener = listener;
    };

    // Override base getPermissionMode to return the Claude-narrow type. Safe
    // because the only writer (setPermissionMode above) accepts only Claude
    // PermissionMode, so the field cannot hold a foreign flavor value.
    getPermissionMode(): PermissionMode | undefined {
        return this.permissionMode as PermissionMode | undefined;
    }

    setModel = (model: SessionModel): void => {
        this.model = model;
    };

    setEffort = (effort: SessionEffort): void => {
        this.effort = effort;
    };

    setNativeSkillNames = (names: readonly string[]): void => {
        this.nativeSkillNames = new Set(names);
    };

    expandSkillReference = (message: string, trailingContext = ''): string => {
        const match = /^\s*\$([^\s]+)(?=\s|$)/.exec(message);
        if (!match || !this.nativeSkillNames.has(match[1])) return message;
        const expanded = `/${match[1]}${message.slice(match[0].length)}`;
        return trailingContext ? `${expanded}\n\n${trailingContext}` : expanded;
    };

    recordLocalLaunchFailure = (message: string, exitReason: LocalLaunchExitReason): void => {
        this.localLaunchFailure = { message, exitReason };
    };

    /**
     * Clear the current session ID (used by /clear command).
     * Also drops durable metadata.claudeSessionId so the next launch does not
     * resume the transcript the user just discarded.
     */
    clearSessionId = (): void => {
        const retiredId = this.durableResumeId ?? this.sessionId;
        this.sessionId = null;
        this.resumeGuardId = null;
        this.durableResumeId = null;
        this.spawnForkRequested = false;
        this.unmaterializedFreshId = null;
        this.awaitingFreshAdopt = true;
        this.client.updateMetadata((metadata) => {
            const previous = typeof metadata.claudeSessionId === 'string'
                ? metadata.claudeSessionId
                : retiredId ?? undefined;
            const history = appendClaudeSessionIdHistory(
                metadata.claudeSessionIdHistory,
                previous,
                ''
            );
            return omitClaudePendingFork(omitClaudeAwaitingTranscript({
                ...metadata,
                claudeSessionId: undefined,
                ...(history.length > 0 ? { claudeSessionIdHistory: history } : {})
            }));
        });
        logger.debug('[Session] Session ID cleared');
    };

    /**
     * Native `/clear` minted a new transcript. Drop the mismatch guard first
     * so the replacement id is adopted even when the previous launch asked
     * to resume A and Claude reported B.
     */
    acceptContextReset = (sessionId: string): void => {
        const retiredId = this.durableResumeId ?? this.sessionId;
        this.sessionId = sessionId;
        this.resumeGuardId = null;
        this.durableResumeId = sessionId;
        this.spawnForkRequested = false;
        this.unmaterializedFreshId = sessionId;
        this.awaitingFreshAdopt = false;
        this.client.updateMetadata((metadata) => {
            const previous = typeof metadata.claudeSessionId === 'string'
                ? metadata.claudeSessionId
                : retiredId ?? undefined;
            const history = appendClaudeSessionIdHistory(
                metadata.claudeSessionIdHistory,
                previous,
                sessionId
            );
            const next = withNativeSessionId(metadata, 'claude', sessionId);
            const withHistory = history.length > 0 ? { ...next, claudeSessionIdHistory: history } : next;
            return omitClaudePendingFork({ ...withHistory, claudeAwaitingTranscript: true });
        });
        logger.debug(`[Session] Context reset adopted ${sessionId}`);
        this.notifySessionFoundListeners(sessionId);
    };

    /**
     * Consume one-time Claude flags from claudeArgs after Claude spawn.
     * Handles: --resume (with or without session ID) and --fork-session.
     * `--fork-session` must be one-shot; keeping it across relaunches would
     * branch again off the already-forked native id.
     *
     * The rewind boundary (--resume-session-at) is NOT managed through this
     * buffer at all: spawns derive it fresh from the durable rewind intent
     * (deriveSpawnArgs), so there is nothing to consume, arm or strip here.
     * A fork-at-message request's boundary rides claudeArgs until the child
     * materializes, but spawns filter boundary flags out and re-derive them,
     * so a stale one on the buffer is inert.
     */
    consumeOneTimeFlags = (): void => {
        this.consumeStartupResumeSessionAt();
        if (!this.claudeArgs) return;

        this.claudeArgs = stripClaudeOneTimeResumeFlags(this.claudeArgs);
        logger.debug(`[Session] Consumed one-time flags, remaining args:`, this.claudeArgs);
    };

    /**
     * Consume an explicit one-shot startup `--resume-session-at` boundary so
     * subsequent respawns never re-truncate the session.
     */
    consumeStartupResumeSessionAt = (): void => {
        if (this.startupResumeSessionAt !== undefined) {
            logger.debug('[Session] Consumed startup --resume-session-at boundary');
            this.startupResumeSessionAt = undefined;
        }
    }
}

function omitClaudeAwaitingTranscript(metadata: Metadata): Metadata {
    if (metadata.claudeAwaitingTranscript === undefined) {
        return metadata;
    }
    const { claudeAwaitingTranscript: _cleared, ...rest } = metadata;
    return rest;
}

function omitClaudePendingFork(metadata: Metadata): Metadata {
    if (
        metadata.claudePendingForkSourceId === undefined
        && metadata.claudePendingForkResumeAt === undefined
    ) {
        return metadata;
    }
    const {
        claudePendingForkSourceId: _forkSource,
        claudePendingForkResumeAt: _forkBoundary,
        ...rest
    } = metadata;
    return rest;
}
