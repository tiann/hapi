/**
 * Sync Engine for HAPI Telegram Bot (Direct Connect)
 *
 * In the direct-connect architecture:
 * - hapi-hub is the hub (Socket.IO + REST)
 * - hapi CLI connects directly to the hub (no relay)
 * - No E2E encryption; data is stored as JSON in SQLite
 */

import { BLOCKED_NOTIFY_STALE_MS, getArchivedFork, getFlavorLabel, getForkChild, getForkPreviewCut, getForkWhileRunning, getLaunchablePermissionModesForFlavor, getNativeChatStore, getNativeIdDedupPolicy, getNativeIdRecoverySource, getNativeSessionId, getNativeSessionIdField, getRewindHistoryRestore, getRewindProtocol, getRewindStopPreparation, NativeIdRecovery, type NativeIdRecoverySource, notifyBlockerKey, isBlockedNotifyStatus, type SessionReadStateRequest, isKnownFlavor, isPermissionModeAllowedForFlavor, isSameNativeIdDedupIdentity, matchesClaudeSessionId, resolveNativeIdDedupIdentity, isLiveLifecycleState, isSteeringSupportedForSession, hasActiveSteeringTurn, MACHINE_CAPABILITIES, type LocalResumeTarget, type NativeSessionIdField, type ResumableSession, type SessionEndReason } from '@hapi/protocol'
import {
    cliBinaryUpdatedOnDisk,
    isMachineCapabilitySkewed,
} from '@hapi/protocol/runnerCapabilities'
import type { AbortChunkedUploadResponse, CursorChatStoreStatus, CursorMigrateOutcome, CursorMigrateToAcpRequest, InitChunkedUploadRequest, InitChunkedUploadResponse, MessageContextResponse, MessageDeliveryMode, MessagesResponse, PermissionDecisionResponse, QueuedStateResponse, RewindConversationErrorCode, SlashCommandsResponse, UploadChunkResponse } from '@hapi/protocol/apiTypes'
import { FORK_PREVIEW_TAIL_ROWS, type ForkBoundary, type ForkBoundaryErrorCode, type ForkPreviewRequest, type ForkPreviewResponse, type ForkPreviewRow } from '@hapi/protocol/forkBoundary'
import type { UsageQueryAgent, UsageQueryAgentSettings, UsageQueryResult, UsageQuerySettingsResponse, UsageQueryTemplate } from '@hapi/protocol/usageQuery'
import type { SteerQueuedMessageResponse } from '@hapi/protocol/schemas'
import { resolvePermissionModeForFlavor } from '@hapi/protocol/peerSpawnDefaults'
import type { SessionStopPreparationLease } from '@hapi/protocol/rpcMethods'
import type { ListLocalSessionsRpcResponse, LocalSessionFlavor } from '@hapi/protocol/localTranscript'
import type { CopilotReasoningEffortResponse, ImplementCodexPlanResult, KimiReasoningEffortResponse } from '@hapi/protocol/apiTypes'
import type { AgentFlavor, BackgroundTask, CodexCollaborationMode, CopilotAgentMode, DecryptedMessage, ExternalRef, PermissionMode, Session, SyncEvent } from '@hapi/protocol/types'
import { hasConversationMessageContent, unwrapRoleWrappedRecordEnvelope } from '@hapi/protocol/messages'
import type { Server } from 'socket.io'
import { createHash, randomUUID } from 'node:crypto'
import type { BranchConversationRequest, BranchConversationResponse } from '@hapi/protocol/apiTypes'
import { branchSessionId, buildBranchPrompt } from './branchTranscript'
import type { Store, CancelQueuedMessageResult } from '../store'
import type { StoredMessage } from '../store/types'
import type {
    MessageContentSearchMatch,
    SessionMessageContentSearchResult
} from '../store/messageContentSearch'
import type { HapiSessionExportResult } from '@hapi/protocol/sessionExport'
import type { RpcRegistry } from '../socket/rpcRegistry'
import { clearAgentTerminalBuffer } from '../socket/agentTerminalBuffer'
import type { SSEManager } from '../sse/sseManager'
import { CursorLegacyMigrator, type CursorLegacyMigratorOptions } from '../cursor/cursorLegacyMigrator'
import { toAttachedJob } from '../store/sessionJobs'
import {
    buildJobTerminalWakePrompt,
    buildJobWakeLocalId,
    isTerminalJobStatus,
    waitUntilSessionActive,
} from './sessionJobWake'
import { SessionReceiptService } from './sessionReceiptService'
import { forgetSessionSteerSentAt, rememberSteerSentAt } from './steerSentAt'

import { isUserInputMessage } from '../store/sessionUserActivity'
import { EventPublisher, type SyncEventListener } from './eventPublisher'
import { MachineCache, type Machine } from './machineCache'
import { MessageService, type RetryIndeterminateMessageResult } from './messageService'
import { createTitleSuggestionService, type TitleSuggestionService } from './titleSuggestion'
import { createInputTranslationService, type InputTranslationService } from './inputTranslation'
import { createPromptTitle } from './promptTitle'
import { resolveForkBoundary, resolveRewindBoundary, invokedTailSeq, type ResolvedBoundary } from './forkBoundary'
import { buildForkSessionSummary } from './forkSessionSummary'
import { isMachineSpawnPreallocatedStub } from '../store/sessions'
import {
    RpcGateway,
    RpcTargetMissingError,
    RunnerStopRpcError,
    type FileSearchOptions,
    type RpcCodexModel,
    type RpcCommandResponse,
    type RpcDeleteUploadResponse,
    type RpcGeneratedImageResponse,
    type RpcListDirectoryResponse,
    type RpcStatFilesResponse,
    type RpcListAgyModelsResponse,
    type RpcListPiModelsResponse,
    type RpcListClaudeModelsResponse,
    type RpcListCodexModelsResponse,
    type RpcListPiSessionsResponse,
    type RpcListOpencodeSessionsResponse,
    type RpcArchiveCodexSessionResponse,
    type RpcListCursorModelsResponse,
    type RpcListOpencodeModelsResponse,
    type RpcListOpencodeModelVariantsResponse,
    type RpcListGrokModelsResponse,
    type RpcListDshModelsResponse,
    type RpcListCopilotModelsResponse,
    type RpcListKimiModelsResponse,
    type RpcListGrokReasoningEffortOptionsResponse,
    type RpcListOpencodeReasoningEffortOptionsResponse,
    type RpcCursorModel,
    type RpcCursorChatStoreStatus,
    type RpcOpencodeModel,
    type RpcPathExistsResponse,
    type RpcReadFileResponse,
    type RpcUploadFileResponse
} from './rpcGateway'
import { resolveConfirmedDshIdentity, SessionCache } from './sessionCache'
import { ArchiveCleanupError } from './archiveCleanupError'
import { AutomaticTitleSuggestionService } from './automaticTitleSuggestion'
import { extractMessageEventType } from '../notifications/eventParsing'
import { SessionEnumerationCache } from './sessionEnumerationCache'
import { buildOperatorUnblockEvent, deliveredOperatorReplyAt, extractSessionNotifySignal, messageReceivedAt, notifySignalIdentity, operatorReplyDeliveredAt, ingestNotifySummaryFromMessage, isDeliveredOperatorReply, isOperatorReplyMessage } from './workGraphNotifyIngest'
import { MetadataSchema, type OpenCodeRewindOperation } from '@hapi/protocol/schemas'
import type { OpenCodeRewindReport } from '@hapi/protocol/apiTypes'
import { extractTodoWriteTodosFromMessageContent } from './todos'
import {
    readAutoBridgeTransientModelErrorsEnabled,
    writeAutoBridgeTransientModelErrorsEnabled
} from '../config/autoBridgeTransientModelErrors'
import { getConfiguration } from '../configuration'
import { getSettingsFile, readSettingsOrThrowCached } from '../config/settings'

/** Startup notify backfill bounds (#1717) — see `backfillRecentNotifySignals`. */
const NOTIFY_BACKFILL_MAX_SESSIONS = 200
const NOTIFY_BACKFILL_MESSAGE_SCAN = 6
/** Ceiling for `findNotifySignalInTranscript`'s paging retry (#1717
 *  cold-review round 30) — matches `getMessages`'s own hard cap, so paging
 *  past it would just re-read the identical last-200 rows forever. */
const NOTIFY_BACKFILL_MESSAGE_SCAN_MAX = 200
/** Page size for `deriveNotifyStateFromTranscriptChunked`'s fallback read
 *  (#1717 cold-review round 36) — bounds how much of a long transcript is
 *  decoded before yielding, rather than one unbounded `getAllMessages`. */
const NOTIFY_BACKFILL_CHUNK_SIZE = 500
/** Extra attempts `deriveNotifyStateFromTranscriptChunked` makes after an
 *  epoch change invalidates a scan (#1717 cold-review round 36) — bounded
 *  so a session under genuinely constant mutation still gives up rather
 *  than retrying forever. */
const NOTIFY_BACKFILL_CHUNKED_SCAN_RETRIES = 2
/** Rewind reconciliation scans deeper than the startup backfill: the retained
 *  footer can sit behind a run of sidechain or tool rows, and missing it there
 *  does not merely delay the signal — the replacement write clears it. */
const NOTIFY_REWIND_MESSAGE_SCAN = 60

type PiResumeAttempt = NonNullable<NonNullable<Session['metadata']>['piResumeAttempt']>
type PtyResumeAttempt = NonNullable<NonNullable<Session['metadata']>['ptyResumeAttempt']>

export type { Session, SyncEvent } from '@hapi/protocol/types'
export type { Machine } from './machineCache'
export type { SyncEventListener } from './eventPublisher'
export type {
    RpcCodexModel,
    RpcCommandResponse,
    RpcDeleteUploadResponse,
    RpcGeneratedImageResponse,
    RpcListDirectoryResponse,
    RpcStatFilesResponse,
    RpcListAgyModelsResponse,
    RpcListPiModelsResponse,
    RpcListClaudeModelsResponse,
    RpcListCodexModelsResponse,
    RpcListPiSessionsResponse,
    RpcListCursorModelsResponse,
    RpcListOpencodeModelsResponse,
    RpcListOpencodeModelVariantsResponse,
    RpcListGrokModelsResponse,
    RpcListDshModelsResponse,
    RpcListCopilotModelsResponse,
    RpcListKimiModelsResponse,
    RpcListGrokReasoningEffortOptionsResponse,
    RpcListOpencodeReasoningEffortOptionsResponse,
    RpcCursorModel,
    RpcCursorChatStoreStatus,
    RpcOpencodeModel,
    RpcPathExistsResponse,
    RpcReadFileResponse,
    RpcUploadFileResponse
} from './rpcGateway'

export type ResumeSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'resume_unavailable' | 'resume_failed'; rollbackSafe?: boolean }

export type ReopenSessionResult =
    | { type: 'success'; sessionId: string; resumed: boolean; cursorSessionProtocol?: 'acp' | 'stream-json' }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'no_machine_online' | 'resume_unavailable' | 'resume_failed' | 'metadata_conflict' }
    | { type: 'incomplete'; message: string; missing: [string, ...string[]] }

export type LocalResumeTargetResult =
    | { type: 'success'; target: LocalResumeTarget }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'resume_unavailable' }

export type LocalResumeTargetByAgentResult =
    | { type: 'success'; target: LocalResumeTarget | null; historical: boolean }
    | { type: 'error'; message: string; code: 'resume_unavailable' }

export type LocalResumePrepareResult =
    | { type: 'success'; revived: boolean }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'session_active' }

export type LocalHandoffResult =
    | { type: 'success' }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'already_local' | 'handoff_failed' | 'control_mode_not_applicable' }

export type ClearOpencodeSessionResult =
    | { type: 'success'; sessionId: string }
    | {
        type: 'error'
        message: string
        code: 'session_not_found' | 'access_denied' | 'clear_unavailable' | 'spawn_failed' | 'replacement_link_failed'
        /** The replacement's workspace no longer exists - a non-retryable
         * conflict, not a transient spawn failure the caller should keep
         * retrying forever. */
        workspaceMissing?: boolean
    }

export type CursorChatStoreStatusResult =
    | { type: 'success'; status: CursorChatStoreStatus }
    | { type: 'error'; message: string; code: 'session_not_found' | 'access_denied' | 'resume_unavailable' | 'no_machine_online' | 'probe_failed' }

function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null
}

/** [hub-arrival time, seq] position tuple used by the notify derivation's
 *  "at or before a boundary" comparisons. Module-level so a cross-session
 *  caller (`computeNotifyStateAcrossDuplicateSessions`'s override check) can
 *  compare a candidate message against another session's OWN boundary
 *  using the exact same seq tiebreak the single-session derivation uses
 *  internally — an untimestamped Codex import stamps every row in its
 *  batch with the same hub-arrival time, so dropping the tiebreak lets an
 *  initiating prompt tie its own still-open footer's timestamp and read as
 *  "at or before" it, same bug the tiebreak exists to prevent in the
 *  first place. */
type NotifyPosition = [number, number]
type DerivedNotifyState = {
    signal: {
        status: string
        at: number
        note: string | null
        receivedAt?: number | null
        /** `notifySignalIdentity`'s identity for this footer — a native
         *  message id when one exists, content otherwise. Two footers can
         *  share every displayed field (status, note, author time) while
         *  being genuinely distinct occurrences; identity is what tells
         *  them apart when a stronger signal than content is available
         *  (#1717 cold-review round 36). */
        identity: string
    } | null
    boundaryAt: number | null
    /** Full tiebreak-aware position of the boundary, for a caller that
     *  needs to compare a FOREIGN message against THIS session's own
     *  boundary precisely — see `computeNotifyStateAcrossDuplicateSessions`.
     *  `boundaryAt` alone drops the seq tiebreak. */
    boundaryPosition: NotifyPosition | null
    authorCutoff: number | null
}
function positionAtOrBefore(a: NotifyPosition, b: NotifyPosition): boolean {
    return a[0] < b[0] || (a[0] === b[0] && a[1] <= b[1])
}

function normalizeUserMessageText(value: string): string | undefined {
    const text = value.trim().replace(/\s+/g, ' ')
    return text.length > 0 ? text : undefined
}

function extractUserMessageText(content: unknown): string | undefined {
    if (typeof content === 'string') {
        return normalizeUserMessageText(content)
    }

    if (Array.isArray(content)) {
        const parts = content
            .map((block) => {
                const record = asRecord(block)
                return record?.type === 'text' && typeof record.text === 'string'
                    ? record.text
                    : null
            })
            .filter((text): text is string => text !== null)
        return normalizeUserMessageText(parts.join(' '))
    }

    const record = asRecord(content)
    if (record?.type === 'text' && typeof record.text === 'string') {
        return normalizeUserMessageText(record.text)
    }

    return undefined
}

function extractClaudeUserMessageTextFromAgentOutput(content: unknown): string | undefined {
    const record = asRecord(content)
    if (record?.type !== 'output') return undefined

    const data = asRecord(record.data)
    if (data?.type !== 'user') return undefined

    const message = asRecord(data.message)
    if (message?.role !== 'user') return undefined

    return extractUserMessageText(message.content)
}

/**
 * The stable field set an OpenCode rewind reservation hashes its transcript
 * against (#1717 cold-review round 21).
 *
 * `hashOpenCodeRewindTranscript` used to hash `JSON.stringify` of the whole
 * `StoredMessage` array. `StoredMessage` keeps growing — this PR alone added
 * `sweptAt` / `receivedAt` / `agentDelivered` — and every one of those fields
 * is emitted as `null` even for an untouched row migrated from an older
 * schema version. A reservation hashed before a hub upgrade can never match
 * the same, unchanged transcript hashed after it: the hash input gained keys
 * the old hub never wrote. The hub then rejected an already-applied native
 * rewind as "source transcript changed" and kept retrying against a
 * reservation it could never satisfy, blocking new prompts.
 *
 * Projecting to this fixed, named field set — the contract as it stood before
 * this PR — means a FUTURE field addition to `StoredMessage` cannot silently
 * repeat the same regression; it would have to touch this function on
 * purpose.
 */
function hashableOpenCodeRewindFields(message: StoredMessage): Record<string, unknown> {
    // Reproduces `toStoredMessage`'s pre-#1717 shape BYTE FOR BYTE: same key
    // order, and the three conditional fields OMITTED when absent rather than
    // defaulted to `null` (cold-review round 22). `JSON.stringify` preserves
    // insertion order and distinguishes a missing key from a `null` one, so
    // either difference alone still changes the hash string for an unchanged
    // transcript — defeating the point of this function. `sweptAt` /
    // `receivedAt` / `agentDelivered` are genuinely new and stay excluded
    // entirely, not nulled: a pre-upgrade hub's serialized row never had
    // those keys at all.
    return {
        id: message.id,
        sessionId: message.sessionId,
        ...(message.contentRevision !== undefined ? { contentRevision: message.contentRevision } : {}),
        content: message.content,
        createdAt: message.createdAt,
        seq: message.seq,
        localId: message.localId,
        invokedAt: message.invokedAt,
        scheduledAt: message.scheduledAt,
        ...(message.deliveryState !== undefined ? { deliveryState: message.deliveryState } : {}),
        ...(message.deliveryPending !== undefined ? { deliveryPending: message.deliveryPending } : {})
    }
}

export function hashOpenCodeRewindTranscript(messages: StoredMessage[]): string {
    return createHash('sha256')
        .update(JSON.stringify(messages.map(hashableOpenCodeRewindFields)))
        .digest('hex')
}

/** What the receipt service watches in a session; snapshotted before an in-place patch. */
type WatchedState = { thinking: boolean; active: boolean }

/**
 * Work a session is doing that its `thinking` flag may not show, in the two
 * kinds receipts care about. `blocked`: it is waiting on a request or on a
 * tool call still running, and cannot go on by itself. `background`: it left
 * work running in the background, which can outlast its turn.
 */
function sessionWork(session: Session): { blocked: boolean; background: boolean } {
    return {
        blocked: Object.keys(session.agentState?.requests ?? {}).length > 0 || session.derivedToolWork === true,
        background: (session.backgroundTasks?.length ?? 0) > 0
    }
}

/** One CLI worker confirms these steers. Codex and Cursor keep a separate delivery owner. */
function ownsSingleWorkerSteerDelivery(flavor: string | null | undefined): boolean {
    return flavor === 'opencode' || flavor === 'claude' || flavor === 'grok'
}

export class SyncEngine {
    private readonly archiveRequests = new Map<string, Promise<void>>()
    // KillSession's beforeKill drain completes before the CLI's async cleanup
    // closes the session socket, so a runner prepare-stop that loses that race
    // can still be honored for the exact killed generation while its archive
    // is in flight.
    private readonly archiveDrainedGenerations = new Map<string, { machineId: string; pid: number; processStartMarker: string }>()
    private readonly eventPublisher: EventPublisher
    private readonly sessionCache: SessionCache
    private readonly machineCache: MachineCache
    private readonly messageService: MessageService
    private readonly titleSuggestionService: TitleSuggestionService
    private readonly inputTranslationService: InputTranslationService
    private readonly automaticTitleSuggestionService: AutomaticTitleSuggestionService
    /** Completed turns whose final chat message may still be in transit. */
    private readonly titleTurnCompletedIds = new Set<string>()
    private readonly rpcGateway: RpcGateway
    private inactivityTimer: NodeJS.Timeout | null = null
    /** Sessions that emitted `session-ready` (Cursor ACP or validated Pi get_state). */
    private readonly sessionReadyIds = new Set<string>()
    /** Same-ID PTY rows with a resume currently in flight. */
    private readonly ptyResumeInFlightIds = new Set<string>()
    /** PTY rows kept fail-closed after a metadata write/clear failure. */
    private readonly ptyResumeQuarantinedIds = new Set<string>()
    /** Original Pi rows with a native resume currently in flight. */
    private readonly piResumeInFlightIds = new Set<string>()
    /** Pi rows whose runner child could not be confirmed terminated. */
    private readonly piResumeQuarantinedIds = new Set<string>()
    /** Unexpected version-skew temp child -> original row whose retry is blocked until child ends. */
    private readonly piUnexpectedTempOriginalIds = new Map<string, string>()
    /** Serialize scratchlist uploads per session so disk-byte caps cannot race. */
    private readonly scratchlistUploadTails = new Map<string, Promise<unknown>>()
    private readonly recoverNativeIdFromMessages: Record<
        NativeIdRecoverySource,
        (sessionId: string, namespace: string, field: NativeSessionIdField) => string | null
    > = {
        [NativeIdRecovery.Claude]: (sessionId, namespace, field) => this.recoverClaudeSessionIdFromMessages(sessionId, namespace, field),
        [NativeIdRecovery.Codex]: (sessionId, namespace, field) => this.recoverCodexSessionIdFromMessages(sessionId, namespace, field),
    }
    /** Coalesce duplicate clear requests so retries cannot spawn two fresh sessions. */
    private readonly opencodeClearTails = new Map<string, Promise<ClearOpencodeSessionResult>>()
    /** Coalesce concurrent resume/reopen requests so parallel callers share in-flight startup. */
    private readonly resumeTails = new Map<string, Promise<ResumeSessionResult>>()
    private readonly reopenTails = new Map<string, Promise<ReopenSessionResult>>()
    /** Serialize fork/rewind per session so concurrent native rollbacks cannot stack. */
    private readonly historyActionsInFlight = new Set<string>()
    private readonly followUpSteerChains = new Map<string, Promise<void>>()
    /** Track Claude rewind RPCs in flight on this hub process so live metadata writes wait for the RPC outcome. */
    private readonly claudeRewindRpcsInFlight = new Map<string, string>()
    /** Pending #1489 wake retries after recoverable pre-delivery failures. */
    private readonly jobTerminalWakeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    private readonly jobTerminalWakeRetryAttempts = new Map<string, number>()
    /** Debounced scan of DB-pending wakes after runner recovery / hub start. */
    private jobWakeRequeueTimer: ReturnType<typeof setTimeout> | null = null
    /** Base delay for wake retries; tests may lower this. */
    private jobWakeRetryBaseMs = 1_000
    private static readonly JOB_WAKE_RETRY_MAX_ATTEMPTS = 8
    /**
     * Single-flight + last-good caches for session enumerations. The backing
     * RPCs can queue for tens of seconds behind a busy engine (mid-turn or
     * reconnecting socket) while clients re-fetch on every session open;
     * enumerations change rarely, so serve cached values and revalidate.
     */
    private readonly slashCommandsEnumeration = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })
    private readonly skillsEnumeration = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })
    /**
     * Same single-flight + last-good treatment for machine/session model
     * lists. The backing RPC round-trips even when healthy (observed ~1s
     * floor, 3-13s under load) and every picker open re-fetches; a stalled
     * engine stretches them past the web server's 30s request cap. Model
     * catalogs change rarely, so serve cached values and revalidate. The
     * 8s cold cap sits well under that request cap — callers get a typed
     * error instead of an opaque gateway timeout.
     */
    private readonly modelListCache = new SessionEnumerationCache({
        ttlMs: 30_000,
        fetchTimeoutMs: 8_000
    })

    /** A model-list payload is only cacheable when the RPC actually
     *  succeeded — error bodies must propagate, never get pinned. */
    private static readonly modelListCacheable = (result: unknown): boolean =>
        !!result && typeof result === 'object' && (result as { success?: unknown }).success === true

    /**
     * A session was merged into another. The receipt rows moved with the
     * merge; what the receipt service watches in memory has to move too, or
     * a turn end reported under the surviving id would not be recognised.
     */
    private onSessionMergedAway(oldSessionId: string, newSessionId: string): void {
        this.releaseSessionEnumerations(oldSessionId)
        this.receiptService?.followMergedSession(oldSessionId, newSessionId)
    }

    /** Drop cached enumeration RPCs for a session leaving the active set
     *  (deleted or archived). The keys are never queried again; without this
     *  the per-session entries would accumulate for the hub's lifetime. */
    private releaseSessionEnumerations(sessionId: string): void {
        this.slashCommandsEnumeration.releaseSession(sessionId)
        this.skillsEnumeration.releaseSession(sessionId)
        this.modelListCache.releaseSession(sessionId)
    }
    /**
     * Hub owner id for accountable work-graph principals (A2A P1/P3).
     * Defaults to "1" for unit tests; startHub overwrites with getOrCreateOwnerId().
     */
    private hubOwnerUserId: string = '1'
    /** Test-only settings root so session-ready reconcile can run without full hub boot. */
    private settingsDataDirForTests: string | null = null
    /** Serialize settings write/fanout with first-activation / session-ready reconcile. */
    private autoBridgeConfigTail: Promise<unknown> = Promise.resolve()
    /**
     * Active Cursor sessions whose last auto-bridge Settings RPC failed.
     * Heartbeats retry persisted desired state until reconcile succeeds.
     */
    private readonly pendingAutoBridgeReconcile = new Set<string>()

    constructor(
        private readonly store: Store,
        private readonly io: Server,
        rpcRegistry: RpcRegistry,
        sseManager: SSEManager,
    ) {
        this.eventPublisher = new EventPublisher(sseManager, (event) => this.resolveNamespace(event))
        this.sessionCache = new SessionCache(store, this.eventPublisher, {
            // mergeSessionData is the single choke point that deletes rows for
            // merges — resume-id rotation here and sessionCache's internal
            // dedup alike — so enumeration cleanup rides on one hook.
            onSessionMergedAway: (oldSessionId, newSessionId) => this.onSessionMergedAway(oldSessionId, newSessionId)
        })
        this.eventPublisher.subscribe((event) => {
            if (event.type === 'message-received') {
                if (isUserInputMessage(event.message.content)) {
                    this.sessionCache.refreshLastUserMessageAt(event.sessionId)
                }
                // A web-spawned ACP session's first prompt often reaches the
                // hub only as a transcript echo from the CLI (the queued row
                // itself never emits message-received). Echoes must not count
                // as fresh user activity, but the provisional title is
                // display-only and gated on the session being untitled, so
                // they may still seed it.
                this.recordPromptTitle(event.sessionId, event.message.content)
                if (!this.sessionCache.getSession(event.sessionId)?.hasConversationContent
                    && hasConversationMessageContent(event.message.content)) {
                    this.sessionCache.refreshConversationContent(event.sessionId)
                }
            } else if (event.type === 'message-cancelled' || event.type === 'messages-invalidated') {
                this.sessionCache.refreshConversationContent(event.sessionId)
            }
        })
        this.machineCache = new MachineCache(store, this.eventPublisher)
        this.inputTranslationService = createInputTranslationService()
        this.messageService = new MessageService(
            store,
            io,
            this.eventPublisher,
            (sessionId, updatedAt) => this.recordSessionActivity(sessionId, updatedAt),
            this.inputTranslationService,
            async () => {
                const dataDir = this.resolveSettingsDataDir()
                if (!dataDir) return false
                const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir))
                return settings.translateInputByDefault === true
            }
        )
        this.titleSuggestionService = createTitleSuggestionService(store)
        this.automaticTitleSuggestionService = new AutomaticTitleSuggestionService(
            this.sessionCache,
            this.titleSuggestionService
        )
        this.rpcGateway = new RpcGateway(io, rpcRegistry)
        this.sessionCache.closeTurnsLeftOpen()
        this.reloadAll()
        this.inactivityTimer = setInterval(() => this.expireInactive(), 5_000)
        // Only startup can prove a pending wake belonged to a dead Hub.
        // A runner reconnect must not steal a live delivery's claim.
        this.store.sessionJobs.clearAbandonedProvisionalWakeClaims()
        this.requeuePendingJobTerminalWakes()
        // Receipts a previous hub process was still holding: load them, and
        // settle those whose session finished in the meantime.
        this.sessionReceipts.sweep()
    }

    setHubOwnerUserId(ownerUserId: string | number): void {
        this.hubOwnerUserId = String(ownerUserId)
    }

    stop(): void {
        this.receiptService?.dispose()
        this.automaticTitleSuggestionService.stop()
        this.titleTurnCompletedIds.clear()
        if (this.inactivityTimer) {
            clearInterval(this.inactivityTimer)
            this.inactivityTimer = null
        }
        if (this.jobWakeRequeueTimer) {
            clearTimeout(this.jobWakeRequeueTimer)
            this.jobWakeRequeueTimer = null
        }
        for (const timer of this.jobTerminalWakeRetryTimers.values()) {
            clearTimeout(timer)
        }
        this.jobTerminalWakeRetryTimers.clear()
        this.jobTerminalWakeRetryAttempts.clear()
    }

    // ---- Receipts ------------------------------------------------------------
    private receiptService: SessionReceiptService | null = null

    /** Lazily built; `sweep()` at hub start loads what a previous process left. */
    get sessionReceipts(): SessionReceiptService {
        this.receiptService ??= new SessionReceiptService({
            store: this.store,
            getSession: (sessionId) => {
                const session = this.sessionCache.getSession(sessionId)
                return session
                    ? {
                        id: session.id,
                        name: session.metadata?.name ?? null,
                        flavor: session.metadata?.flavor ?? null,
                        active: session.active === true,
                        thinking: session.thinking === true,
                        ...sessionWork(session)
                    }
                    : null
            },
            wake: (sessionId) => this.wakeForReceipt(sessionId),
            sendMessage: (sessionId, payload) => this.sendMessage(sessionId, { ...payload, sentFrom: 'hapi-system' }),
            log: (message, detail) => console.warn(message, detail)
        })
        return this.receiptService
    }

    /**
     * Start a session a reply is waiting for, if it is not running: the same
     * door a job's wake goes through. True once it is active, or when it was
     * already; false when it could not be started now, or did not come up in
     * time — the reply then waits for the machine to report in.
     */
    private async wakeForReceipt(sessionId: string): Promise<boolean> {
        const session = this.sessionCache.getSession(sessionId)
        const namespace = session?.namespace
        if (!session || !namespace) return false
        if (session.active) return true
        const resume = await this.resumeSession(sessionId, namespace)
        if (resume.type !== 'success') return false
        return waitUntilSessionActive({
            getActive: () => this.sessionCache.getSession(resume.sessionId)?.active === true,
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            now: Date.now,
            timeoutMs: 30_000,
            pollMs: 250
        })
    }

    /** Whether a message with this localId is in the session's transcript, queued or already taken. */
    sessionHasMessage(sessionId: string, localId: string): boolean {
        return this.store.messages.lookupQueuedMessage(sessionId, localId).status !== 'absent'
    }

    private snapshotWatchedState(session: Session | undefined): WatchedState {
        return { thinking: session?.thinking === true, active: session?.active === true }
    }

    /**
     * Tell the receipt service what changed for a session. `applySessionPatch`
     * mutates the cached session in place, so `before` is a snapshot taken
     * ahead of it.
     */
    private observeWatchedState(sessionId: string, before: WatchedState, after: Session | undefined): void {
        if (!this.receiptService) return
        const next = this.snapshotWatchedState(after)
        this.receiptService.observe(sessionId, {
            thinking: next.thinking,
            active: next.active,
            ...(after ? sessionWork(after) : { blocked: false, background: false })
        })
    }

    subscribe(listener: SyncEventListener): () => void {
        return this.eventPublisher.subscribe(listener)
    }

    private resolveNamespace(event: SyncEvent): string | undefined {
        if (event.namespace) {
            return event.namespace
        }
        if ('sessionId' in event) {
            return this.getSession(event.sessionId)?.namespace
        }
        if ('machineId' in event) {
            return this.machineCache.getMachine(event.machineId)?.namespace
        }
        return undefined
    }

    getSessions(): Session[] {
        return this.sessionCache.getSessions()
    }

    /** See `SessionCache.hubGeneration` (#1717 cold-review round 29). */
    get hubGeneration(): string {
        return this.sessionCache.hubGeneration
    }

    /**
     * Operator manually marks a session unblocked (#1717).
     *
     * Two effects, deliberately: it dismisses the chrome, AND it writes a
     * work-graph event. Replying to an agent leaves the rationale in the
     * transcript for anyone to read later; dismissing
     * silently would leave a state change with no "why", which is exactly the
     * gap the reason prompt exists to close.
     */
    /** Confirmed prompt delivery cleared the agent's last self-report (#1717). */
    clearSessionLastNotifyOnDelivery(sessionId: string, deliveredAt?: number): void {
        // A hub stamp, and compared only against other hub stamps: a footer's
        // hub ARRIVAL on the way in, and the author time of the footer this
        // delivery superseded on the way past. The footer's own timestamp is
        // the runner's clock and is never measured against this.
        this.sessionCache.clearSessionLastNotify(sessionId, deliveredAt)
    }

    /** The CLI confirmed that the agent received a prompt. */
    handlePromptDelivered(sessionId: string, deliveredAt: number, steered: boolean): void {
        this.clearSessionLastNotifyOnDelivery(sessionId, deliveredAt)
        // A steered prompt joins the running turn instead of starting one.
        if (!steered) this.sessionCache.noteTurnPromptDelivered(sessionId, deliveredAt)
    }

    /** @throws {BlockedAckMissingKeyError} see `SessionCache.setSessionBlockedAck`. */
    acknowledgeSessionBlocked(
        sessionId: string,
        reason: string,
        observedAt?: number,
        observedKey?: string
    ): { at: number; reason: string } | null {
        const session = this.getSession(sessionId)
        if (!session) return null

        // The ledger has to describe the blocker the operator READ, not
        // whatever the session reports at confirmation time. If a newer footer
        // landed while they were typing, recording that one attaches their
        // reason to something they never saw.
        const observedNotify = session.lastNotify
            && (!observedKey || observedKey === `notify:${session.lastNotify.at}`)
            ? session.lastNotify
            : null
        const priorNotify = observedNotify
        // Watermark the blocker the operator actually reviewed, not the hub's
        // receive time. A permission request or footer that landed between the
        // dialog opening and this call is a blocker they never saw, and
        // stamping `now` would silence it under a reason written for another.
        // Clamped so a skewed or forged client clock cannot dismiss the future.
        const ackAt = typeof observedAt === 'number'
            ? Math.min(observedAt, Date.now())
            : Date.now()
        const ack = this.sessionCache.setSessionBlockedAck(sessionId, reason, ackAt, observedKey)
        if (!ack) return null

        // The ledger records WHEN THE OPERATOR DECIDED, which is now — not the
        // blocker's own timestamp, and not `ack.at`, which is kept monotonic
        // and so may belong to a newer prompt than the one just dismissed.
        // The log sorts by event time, so either of those filed today's
        // rationale among days-old activity, or outside a recent-events window
        // entirely. What was dismissed is carried as detail instead.
        const decidedAt = Date.now()
        try {
            this.store.workGraph.insertEvent(session.namespace, buildOperatorUnblockEvent({
                sessionId,
                ownerUserId: this.hubOwnerUserId,
                reason,
                acknowledgedAt: decidedAt,
                observedAt: ackAt,
                // Carry the identity even when the footer it named has already
                // been replaced: an event that records the reason with null
                // prior fields cannot be matched back to what was dismissed.
                observedKey: observedKey ?? null,
                priorNotify: priorNotify
            }), { ts: decidedAt })
        } catch (error) {
            // Best-effort ledger capture — never fail the operator's dismissal
            // because the event log rejected the row.
            console.error('[work-graph] operator_unblock capture failed', error)
        }

        return ack
    }

    /**
     * One-shot startup backfill for the blocked session-list chrome (#1717).
     *
     * `lastNotify` is normally stamped as messages arrive, so a hub upgraded
     * mid-flight would show nothing until every agent speaks again. Rather than
     * rescan every session's history (600+ sessions x 200 messages), only look
     * at sessions that moved inside the staleness window the UI actually
     * renders loudly — anything older would be drawn muted anyway.
     *
     * Sessions with no footer in their last few messages are rescanned on each
     * restart. That is accepted: the candidate set is already bounded by both
     * the 24h window and `NOTIFY_BACKFILL_MAX_SESSIONS`, and a "we looked and
     * found nothing" marker would be more state than the scan costs.
     *
     * `maxSessions` bounds each BATCH's transcript-scanning work, not the
     * total candidate set (#1717 cold-review round 27): a `.slice` cutting
     * the newest-first-sorted list off at the cap permanently excluded the
     * 201st-and-later recently-active session, even one whose last message
     * is a genuinely unanswered footer — every restart kept rescanning the
     * same 200 newer sessions and never reached it until something else
     * made it speak again. Looping in batches instead covers every
     * candidate inside the 24h window while still scanning transcripts
     * `maxSessions` at a time per batch.
     *
     * Yields after every session, not just every batch (#1717 cold-review
     * round 34): a session whose scan falls through to the unbounded
     * transcript read (rounds 33/34) can take real time on its own, and a
     * fleet of them hitting that path on the SAME restart previously ran
     * back-to-back inside this one timer callback, delaying REST and
     * Socket.IO traffic for however long the whole candidate set took.
     * `setImmediate` lets queued I/O drain between sessions without
     * changing which sessions get scanned or what they resolve to.
     */
    async backfillRecentNotifySignals(options: { now?: number; maxSessions?: number } = {}): Promise<number> {
        const now = options.now ?? Date.now()
        const maxSessions = options.maxSessions ?? NOTIFY_BACKFILL_MAX_SESSIONS
        const candidates = this.sessionCache.getSessions()
            .filter((session) => !session.lastNotify
                && now - session.updatedAt <= BLOCKED_NOTIFY_STALE_MS)
            .sort((a, b) => b.updatedAt - a.updatedAt)

        let stamped = 0
        for (let offset = 0; offset < candidates.length; offset += maxSessions) {
            const batch = candidates.slice(offset, offset + maxSessions)
            for (const session of batch) {
                if (await this.restoreNotifySignalFromTranscript(session.id)) stamped += 1
                await new Promise<void>((resolve) => setImmediate(resolve))
            }
        }
        return stamped
    }

    /**
     * Re-derive `lastNotify` from the stored transcript, newest footer wins.
     *
     * Returns true when a footer was found and stamped.
     */
    private async restoreNotifySignalFromTranscript(sessionId: string): Promise<boolean> {
        const signal = await this.findNotifySignalInTranscript(sessionId)
        if (!signal) return false
        this.sessionCache.setSessionLastNotify(sessionId, signal)
        return true
    }

    /**
     * Newest eligible footer in the retained transcript, or null.
     *
     * Pages the scan window outward, but a FOUND SIGNAL only short-circuits
     * once we've seen ENOUGH of the transcript to rule out an earlier
     * occurrence of its identity, not just once ANY boundary happens to be
     * in view (#1717 cold-review round 32 — the round 31 fix still stopped
     * one case too early). A reply that exists in the current window but
     * is unrelated to the found footer can set `boundaryAt` non-null
     * without the window reaching far enough back to contain the ORIGINAL
     * footer+reply pair a later exact-text replay needs to be recognized
     * against — `deriveNotifyStateFromTranscript` can then read that
     * replay as live, having nothing in view to supersede it with.
     *
     * The asymmetry that makes this safe to bound: a CONCLUSIVELY IDLE
     * result (`signal === null` with a boundary established) is stable
     * under MORE history — every message paging-further reveals is OLDER
     * than everything already seen, hence at-or-before the same boundary,
     * hence superseded by POSITION alone regardless of content. A result
     * reporting something LIVE has no equivalent guarantee — an identical,
     * already-answered occurrence could still be waiting further back —
     * so only the idle case may return early; a found signal keeps paging
     * to the cap, where whatever was last found becomes the best
     * available answer.
     *
     * The cap itself is a hard ceiling, not just this loop's own choice:
     * `store.messages.getMessages` never returns more than its own 200-row
     * limit regardless of the depth requested, so widening `depth` further
     * cannot reach a footer — or the reply/original pair that would
     * supersede a replay of one — sitting beyond the newest 200 rows
     * (#1717 cold-review round 33). Falling through to a full scan closes
     * the gap; only the rare session whose signal survived every doubling
     * up to the cap pays for it, since anything else resolved well under
     * it. That fallback reads in bounded pages with a yield between each
     * rather than one synchronous decode of the whole transcript (#1717
     * cold-review round 36) — this is the one caller unbounded enough to
     * make that cost worth paying for; the other three (reconcile-after-
     * rewind, reconcile-after-import, cross-duplicate-session resolution)
     * are each already rare enough on their own that one synchronous scan
     * is an acceptable cost.
     *
     * The idle short-circuit's own stability argument assumed `seq`
     * tracks real arrival order, which `mergeSessionMessages` breaks: it
     * shifts the destination's existing rows ABOVE every incoming source
     * row, so an OLDER destination reply can sit inside a small window
     * while a NEWER, still-unanswered source footer sits at a LOWER seq
     * just outside it — paging further back after a merge can reveal
     * something NEWER, not just older (#1717 cold-review round 34).
     * `getMessageEpoch` is bumped by every merge (and rewind, a false
     * positive here but a safe one), so epoch 0 is the one case the
     * original ordering assumption is still actually true for — the
     * short-circuit stays restricted to that case; everything else pages
     * to the cap and falls through like the found-signal path already
     * does.
     */
    private async findNotifySignalInTranscript(
        sessionId: string,
        scanDepth: number | null = NOTIFY_BACKFILL_MESSAGE_SCAN
    ): Promise<{ status: string; at: number; note: string | null; seq?: number | null } | null> {
        if (scanDepth === null) return (await this.deriveNotifyStateFromTranscriptChunked(sessionId))?.signal ?? null
        const seqOrderIsArrivalOrder = this.store.messages.getMessageEpoch(sessionId) === 0
        let depth = scanDepth
        for (;;) {
            const result = this.deriveNotifyStateFromTranscript(sessionId, depth)
            if (seqOrderIsArrivalOrder && result.signal === null && result.boundaryAt !== null) return null
            if (depth >= NOTIFY_BACKFILL_MESSAGE_SCAN_MAX) {
                return (await this.deriveNotifyStateFromTranscriptChunked(sessionId))?.signal ?? null
            }
            depth = Math.min(depth * 4, NOTIFY_BACKFILL_MESSAGE_SCAN_MAX)
        }
    }

    /**
     * Derive both the surviving footer and its clear boundary from the
     * transcript, each in the only domain that can order it (#1717).
     *
     * Two separate comparisons, deliberately not one sort:
     *
     *  - footer vs footer: both were stamped by the same agent runner inside
     *    one transcript, so authorship time is authoritative between them.
     *    Insertion `seq` is not — Claude replays an older footer after a newer
     *    one and it lands at a HIGHER seq while being older in fact.
     *  - footer vs reply: the footer's own timestamp is the runner's clock and
     *    the reply's is the hub's, so no comparison between those is sound in
     *    either direction. The footer's hub ARRIVAL is, because the boundary is
     *    a hub stamp too. A position cannot serve: cancelling a queued row
     *    frees its `seq` for reuse, and a merge renumbers one side's positions
     *    into something synthetic rather than real.
     *
     * A single ordering key cannot satisfy both, which is why mixing hub
     * invocation times with runner footer times could drop a blocker still
     * visible in the transcript whenever the two clocks disagreed.
     */
    private deriveNotifyStateFromTranscript(
        sessionId: string,
        scanDepth: number | null = NOTIFY_BACKFILL_MESSAGE_SCAN
    ): DerivedNotifyState {
        const scanned = scanDepth === null
            ? this.store.messages.getAllMessages(sessionId)
            : this.store.messages.getMessages(sessionId, scanDepth)
        return this.deriveNotifyStateFromMessages(scanned)
    }

    /**
     * Same derivation as `deriveNotifyStateFromTranscript`, but reading the
     * full transcript in bounded pages with a yield between each rather
     * than one synchronous `getAllMessages` decode (#1717 cold-review
     * round 36). Only the startup backfill's unbounded fallback uses
     * this — every other caller already bounds its own read depth or
     * accepts paying for one full scan on a rare rewind, so there is no
     * need to route them through an extra await.
     *
     * Each yield is a window for a concurrent change to invalidate a page
     * already read — most importantly a rewind deleting a row, whose OWN
     * reconciliation then correctly derives and writes state from the
     * retained history while this scan's accumulated pages still contain
     * the deleted row. Finishing anyway and returning its signal would
     * let a caller that stamps it (the backfill) overwrite that correct,
     * more recent write with one computed from data that no longer
     * exists (#1717 cold-review round 36). `getMessageEpoch` is bumped by
     * every rewind and merge, but ALSO by changes with nothing to do
     * with notify state at all — cancelling a future-scheduled prompt,
     * for one — which do no reconciliation of their own, so discarding
     * unconditionally on any epoch change left a session with a
     * genuinely unanswered footer sitting out of Blocked until the next
     * restart's scan or a fresh live report. Retrying a bounded number of
     * times absorbs exactly that case — a retry against an epoch a
     * rewind already reconciled just recomputes the same correct answer
     * reconciliation already wrote, so there is no harm in not knowing
     * which kind of change it was.
     */
    private async deriveNotifyStateFromTranscriptChunked(sessionId: string): Promise<DerivedNotifyState | null> {
        for (let attempt = 0; attempt <= NOTIFY_BACKFILL_CHUNKED_SCAN_RETRIES; attempt += 1) {
            const result = await this.deriveNotifyStateFromTranscriptChunkedOnce(sessionId)
            if (result !== null) return result
        }
        return null
    }

    /** One attempt of the scan `deriveNotifyStateFromTranscriptChunked` retries. */
    private async deriveNotifyStateFromTranscriptChunkedOnce(sessionId: string): Promise<DerivedNotifyState | null> {
        const epochBefore = this.store.messages.getMessageEpoch(sessionId)
        const scanned: StoredMessage[] = []
        let afterSeq = 0
        for (;;) {
            const page = this.store.messages.getMessagesPage(sessionId, afterSeq, NOTIFY_BACKFILL_CHUNK_SIZE)
            if (page.length === 0) break
            scanned.push(...page)
            afterSeq = page[page.length - 1]!.seq
            if (page.length < NOTIFY_BACKFILL_CHUNK_SIZE) break
            await new Promise<void>((resolve) => setImmediate(resolve))
        }
        if (this.store.messages.getMessageEpoch(sessionId) !== epochBefore) return null
        return this.deriveNotifyStateFromMessages(scanned)
    }

    private deriveNotifyStateFromMessages(scanned: StoredMessage[]): DerivedNotifyState {
        // Position in the hub's arrival order, with `seq` breaking ties.
        //
        // The tie-break is not cosmetic: a Codex Desktop transcript carries no
        // per-message timestamps, so the importer stamps every row with the
        // same import time. Comparing arrival alone then made a transcript's
        // FINAL message — an unanswered blocked footer — compare equal to the
        // prompt that started it and read as already answered, so the
        // conversation went missing from Blocked entirely. `seq` is the native
        // transcript order for imported rows, which is exactly the information
        // the timestamps lack.
        const position = (message: StoredMessage): NotifyPosition =>
            [messageReceivedAt(message), message.seq]
        const atOrBefore = positionAtOrBefore

        // Where the operator's most recent genuine reply sits. Only a reply the
        // agent was actually given counts: a locally handled slash command has
        // `invoked_at` stamped but answered nothing.
        let boundary: NotifyPosition | null = null
        let boundaryAt: number | null = null
        for (const message of scanned) {
            if (!isDeliveredOperatorReply(message)) continue
            const here: NotifyPosition = [operatorReplyDeliveredAt(message), message.seq]
            if (boundary === null || !atOrBefore(here, boundary)) {
                boundary = here
                boundaryAt = here[0]
            }
        }

        // Reconstruct the author cutoff that live ingestion holds in
        // `last_notify_cleared_author_at`.
        //
        // That cutoff is SESSION state, so a derivation that reads only the
        // transcript cannot see it — and a rewind retaining both the reply and
        // an older footer replay would hand back the replay that live
        // ingestion had already rejected, reopening an answered turn. The
        // transcript does carry the equivalent: any footer that arrived at or
        // before the boundary belongs to a turn the reply superseded, so
        // nothing authored at or before the newest of those can be current.
        let authorCutoff: number | null = null
        // Identities of the footers the boundary superseded. A Claude replay
        // is the SAME footer stored a second time — same status, same note,
        // same author timestamp — and it arrives after the reply, so neither
        // arrival nor a strict author comparison can reject it. Identity can.
        // This is what keeps the strict comparison below safe: equal author
        // times are accepted for a genuinely new footer (an untimestamped
        // import synthesizes one timestamp for every row) but refused for an
        // exact duplicate of something already answered.
        const supersededIdentities = new Set<string>()
        const identity = notifySignalIdentity
        const footers: Array<{
            signal: { status: string; at: number; note: string | null }
            position: NotifyPosition
            identity: string
        }> = []
        for (const message of scanned) {
            const signal = extractSessionNotifySignal(message.content, message.createdAt)
            if (!signal) continue
            const here = position(message)
            footers.push({ signal, position: here, identity: identity(message, signal) })
            if (boundary !== null && atOrBefore(here, boundary)) {
                if (authorCutoff === null || signal.at > authorCutoff) authorCutoff = signal.at
                supersededIdentities.add(identity(message, signal))
            }
        }

        // The newest footer the boundary does not already answer. Eligibility
        // is decided on arrival order (same clock as the boundary) and on the
        // author cutoff (same clock as the other footers); which of the
        // eligible ones is newest is decided on AUTHOR time.
        let best: {
            signal: { status: string; at: number; note: string | null }
            position: NotifyPosition
            identity: string
        } | null = null
        for (const footer of footers) {
            if (boundary !== null && atOrBefore(footer.position, boundary)) continue
            // STRICTLY older, not "at or older". An untimestamped Codex
            // Desktop import synthesizes one timestamp for every row, so an
            // earlier turn's footer sets a cutoff EQUAL to the final footer's
            // author time — and `<=` then discarded a blocker that is still
            // unanswered and is the last thing in the transcript. Where the
            // author clock cannot discriminate, position already has: this
            // footer is after the boundary. A genuine replay is strictly
            // older than the footer it duplicates, so `<` still rejects it.
            if (authorCutoff !== null && footer.signal.at < authorCutoff) continue
            // An exact duplicate of a footer the reply already answered.
            if (supersededIdentities.has(footer.identity)) continue
            if (best === null
                || footer.signal.at > best.signal.at
                || (footer.signal.at === best.signal.at && !atOrBefore(footer.position, best.position))) {
                best = footer
            }
        }
        return {
            signal: best === null ? null : { ...best.signal, receivedAt: best.position[0], identity: best.identity },
            boundaryAt,
            boundaryPosition: boundary,
            authorCutoff
        }
    }

    /**
     * Reconcile the persisted notify signal after history truncation (#1717).
     *
     * A rewind can delete the very message whose footer is driving the blocked
     * chrome. Nothing else repairs that: a Codex rollback does not start a new
     * turn, so the clear-on-new-turn transition never fires, and the next
     * refresh simply re-reads the stale columns.
     */
    private reconcileNotifySignalAfterTruncate(sessionId: string): void {
        // Derive FIRST, then write the signal and its boundary together.
        //
        // Clearing and restoring as two steps made the restore fail its own
        // check: the clear stamps the boundary at `now`, and the retained
        // footer predates that, so a session whose retained history still ends
        // blocked dropped out of the Blocked section entirely. After a
        // truncation the transcript is the truth, not arrival order.
        const session = this.sessionCache.getSession(sessionId)
        if (!session) return
        // Scan ALL retained history. Any fixed window is wrong here: a miss
        // does not delay the signal, it writes null and drops the session out
        // of Blocked while its transcript still ends unanswered. Rewind is
        // rare, so the full read is affordable.
        // Scope the boundaries to the surviving transcript too. They were left
        // describing deleted history, and the clear's MAX meant no later
        // delivery could lower them again — so after a rewind the session
        // could reject every genuine footer it went on to emit.
        const retained = this.deriveNotifyStateFromTranscript(sessionId, null)
        this.sessionCache.replaceNotifyAfterTruncate(
            sessionId,
            retained.signal,
            retained.boundaryAt ?? 0,
            retained.authorCutoff
        )
    }

    /**
     * Re-derive the blocked signal after importing a transcript (#1717).
     *
     * An import replays historical rows through live ingestion, which saves
     * each footer as it passes but never clears one: an imported reply does
     * not go through the CLI delivery callback, so nothing marks the footer it
     * answered as answered. The conversation entered Blocked on a footer its
     * own transcript closes.
     *
     * The ordinary derivation is correct here, because an imported row carries
     * the transcript's own time in BOTH `received_at` and `invoked_at` — so
     * its footers and its replies are directly comparable, exactly as live
     * rows are in the hub's clock. Only the one-shot re-derivation is needed.
     */
    reconcileNotifySignalAfterImport(sessionId: string): void {
        if (!this.sessionCache.getSession(sessionId)) return
        const derived = this.deriveNotifyStateFromTranscript(sessionId, null)
        this.sessionCache.replaceNotifyAfterTruncate(
            sessionId,
            derived.signal,
            derived.boundaryAt ?? 0,
            derived.authorCutoff
        )
    }

    /**
     * Compute the blocked/notify projection across a Codex Desktop
     * duplicate-session merge group, from every session's OWN untouched
     * pre-merge messages (#1717). Does NOT commit the result — see
     * `applyReconciledNotifyState`, which a caller must invoke AFTER the
     * merge finishes touching the transcript, not before.
     *
     * Each session's own signal is derived independently, via the ordinary
     * SINGLE-session derivation — never combined across sessions on a raw
     * timestamp. A Codex Desktop import carries NO per-row timestamp at all;
     * every row of one import batch is stamped with that import's OWN wall
     * clock moment, which can land arbitrarily far after (or before) a
     * live session's real activity on the SAME thread. Comparing "latest by
     * hub arrival" across sessions therefore compares two numbers that do
     * not mean the same thing, and an import whose own transcript genuinely
     * ends blocked can beat a live session that already answered the exact
     * same footer, purely because the import happened to run later in
     * wall-clock terms than the live reply did.
     *
     * What IS sound across sessions is CONTENT: if session A's own
     * self-consistent timeline shows a reply answering a footer with a given
     * status+note, that fact holds regardless of what any OTHER session's
     * copy of the same footer is stamped with. So a session's own blocked
     * signal is overridden (treated as already answered) when ANY session
     * in the group — using only ITS OWN clock, full tiebreak included — shows
     * that same status+note at or before ITS OWN boundary. Dropping the seq
     * tiebreak here (comparing bare `messageReceivedAt` numbers) reopens
     * exactly the bug the tiebreak exists to prevent: an untimestamped
     * import stamps its initiating prompt and its own still-open footer with
     * the SAME arrival time, so a bare `<=` reads the footer as "at or
     * before" the prompt's own position and misreads it as answered by it.
     *
     * Among whatever's left unresolved, the representative is picked by the
     * SAME deterministic order the merge already sorts its sessions into
     * (most messages, then newest `updatedAt`, then session id) — preferring
     * canonical's own signal, falling back to the first surviving duplicate
     * in that order. This is the exact order the row-dedup loop in the merge
     * processes sources in, so the chosen signal and whichever row the
     * content-dedup happens to keep are never pointing at different events.
     *
     * `sessionIds` MUST already be in that order — this function trusts the
     * caller's sort (`survivors[0]`) rather than re-deriving it, so passing
     * an arbitrary order silently changes which signal represents the
     * group, with nothing here to catch it.
     *
     * The winner's own dismissal is SNAPSHOTTED here, not transferred
     * here: when the winner is a source about to be deleted, its ack
     * keys only exist before the merge removes that session, so there is
     * no later point left to READ them from — but the WRITE, like
     * canonical's own strip below, is deferred to
     * `applyReconciledNotifyState` (returned as `pendingAckTransfer`),
     * for the same reason: writing it immediately committed the merge
     * even when the caller's own later steps refused it. Applying the
     * strip BEFORE the transfer there, in that fixed order, is what
     * keeps the two from clobbering each other when both apply to the
     * SAME coincidental key (#1717 cold-review round 36) — see the
     * comment where `pendingAckTransfer` is computed, below.
     */
    computeNotifyStateAcrossDuplicateSessions(
        // Caller's deterministic merge order (most messages, newest
        // `updatedAt`, then session id) — canonical first. See the doc
        // comment above; this function does not re-sort.
        sessionIds: string[],
        canonicalSessionId: string,
        namespace: string
    ): {
        signal: { status: string; at: number; note: string | null; receivedAt?: number | null } | null
        boundaryAt: number | null
        authorCutoff: number | null
        /** Computed but not yet applied — see `applyReconciledNotifyState`
         *  (#1717 cold-review round 36). `null` when canonical's own
         *  dismissal needs no change. */
        pendingCanonicalAckEdit:
            | { kind: 'clear' }
            | { kind: 'set'; at: number; reason: string; keys: string[] }
            | null
        /** Winner's own ack, snapshotted before the merge can delete that
         *  session, for `applyReconciledNotifyState` to transfer onto
         *  canonical AFTER `pendingCanonicalAckEdit` above — applying the
         *  strip and the transfer in that order is what keeps a
         *  winningKey the winner legitimately owns from being removed by
         *  a strip computed before the transfer added it back (#1717
         *  cold-review round 36). `null` when the winner IS canonical
         *  (nothing to transfer) or has nothing to transfer.
         */
        pendingAckTransfer: {
            fromSessionId: string
            winningKey: string
            sourceSnapshot: { blockedAckAt: number | null; blockedAckKeys: string[] | null; blockedAckReason: string | null }
        } | null
    } {
        let pendingCanonicalAckEdit: {
            kind: 'clear'
        } | {
            kind: 'set'
            at: number
            reason: string
            keys: string[]
        } | null = null
        let pendingAckTransfer: {
            fromSessionId: string
            winningKey: string
            sourceSnapshot: { blockedAckAt: number | null; blockedAckKeys: string[] | null; blockedAckReason: string | null }
        } | null = null
        const perSession = sessionIds.map((sessionId) => ({
            sessionId,
            ackKeys: this.store.sessions.getSessionByNamespace(sessionId, namespace)?.blockedAckKeys ?? [],
            derived: this.deriveNotifyStateFromTranscript(sessionId, null)
        }))

        // No cross-session "already resolved" check (#1717 cold-review
        // round 31) — there used to be one here, matching a candidate's
        // signal against a SIBLING's transcript by status+note CONTENT.
        // Content equality is not evidence the two occurrences are the
        // SAME real event: the self-exclusion fix (round 29) already
        // proved recurring identical text is a real pattern, not
        // hypothetical, and nothing stops the SAME pattern splitting
        // across two duplicate sessions' independently-synced histories
        // instead of within one. Matching would need a stable cross-copy
        // identity to be sound, and #1717 (filed as hapi#2577) traced that
        // none exists today for any flavor's live-vs-imported pairing —
        // the dominant real scenario this code has to handle.
        //
        // Given that, the only safe default is to decline: a session's own
        // self-consistent derivation (which DOES use real identity for its
        // own within-session ordering) is trusted as-is, full stop. The
        // cost is a dismissal legitimately recorded on a sibling session
        // occasionally not carrying across the merge — an answered blocker
        // stays visible until something touches it directly. That is the
        // safe direction to be wrong in; the alternative (matching by
        // content) can hide a genuinely unanswered blocker instead, which
        // is the failure this entire subsystem exists to prevent.
        const survivors = perSession.filter((source) => source.derived.signal !== null)
        // When survivors report DIFFERENT content, the representative is
        // whichever one's signal is newest by author time, not whichever
        // sorts first in the merge's canonical-selection order (most
        // messages, newest updatedAt) — that order answers "which
        // session's OTHER metadata to keep," a different question from
        // "which blocker is most current" (#1717 cold-review round 32). A
        // session can have fewer messages and still be reporting the
        // genuinely later real episode; picking the first survivor in
        // merge order silently preferred an older blocker from a longer
        // duplicate over a newer one from a shorter sibling.
        //
        // But when every survivor reports the IDENTICAL status+note, author
        // time stops being a safe tie-break: an untimestamped Codex import
        // stamps every row with the import's OWN wall-clock moment, not a
        // real conversation timestamp (#1717 cold-review round 25's test
        // scenario — two projections of the SAME event, each a duplicate's
        // own import batch artifact). Comparing those as if "later" meant
        // "more current" would just be cross-session content+timestamp
        // matching again, wearing a tie-break's clothes. Identical content
        // keeps the deterministic merge order instead — the question is
        // genuinely undecidable from the data, same reasoning as declining
        // to resolve by content above, so pick the SAME default that
        // reasoning already settled on.
        //
        // Picking by author time across DIFFERENT content is itself only
        // safe between two signals of the SAME polarity — two blockers, or
        // two non-blocking reports. Between a blocked survivor and a
        // non-blocking one it reopens the exact question round 31 declined
        // to answer by content, just dressed as a timestamp comparison: an
        // untimestamped import stamps its last row with the IMPORT's own
        // wall-clock moment, which can land after a live session's
        // genuinely earlier blocked report in raw numeric terms while the
        // import's real episode is actually OLDER — a later number does
        // not mean it actually resolved the other session's blocker
        // (#1717 cold-review round 33). Restrict the pool to blocked
        // survivors whenever any exist; a non-blocking report only wins
        // when nothing survived blocked.
        //
        // "Blocked" means any status the list itself treats as a blocker
        // (`stalled`, `needs_decision`, ... — not just the literal string
        // `blocked`), and a survivor whose OWN session already dismissed
        // that exact signal does not count as an unresolved one either
        // (#1717 cold-review round 34) — otherwise a newer, already-
        // acknowledged report could still outrank a distinct, genuinely
        // unresolved blocker from a sibling purely by author time, and a
        // live session reporting `stalled` (true but not literally
        // "blocked") lost to a stale import's `done` for the same reason
        // round 33 fixed for the literal status.
        const unresolvedBlockedSurvivors = survivors.filter((source) => {
            const signal = source.derived.signal!
            if (!isBlockedNotifyStatus(signal.status)) return false
            return !source.ackKeys.includes(notifyBlockerKey(signal.at))
        })
        const pool = unresolvedBlockedSurvivors.length > 0 ? unresolvedBlockedSurvivors : survivors
        const distinctContents = new Set(
            pool.map((source) => `${source.derived.signal!.status} ${source.derived.signal!.note ?? ''}`)
        )
        const winner = distinctContents.size <= 1
            ? (pool[0] ?? null)
            : pool.reduce<typeof pool[number] | null>(
                (latest, candidate) => (
                    latest === null || candidate.derived.signal!.at > latest.derived.signal!.at
                ) ? candidate : latest,
                null
            )

        if (winner && winner.derived.signal !== null) {
            const winningKey = notifyBlockerKey(winner.derived.signal.at)
            // `notifyBlockerKey` is a function of the timestamp alone, so a
            // DISTINCT footer that happens to share CANONICAL's own author
            // time with something canonical already dismissed produces the
            // SAME key — exactly the untimestamped-import coincidence round
            // 25 already established happens in practice. Left untouched,
            // canonical's stale dismissal of its OWN (different) footer
            // would silently suppress the winner's unrelated one on the
            // web side, which only ever sees keys, never content (#1717
            // cold-review round 36). Strip it first, before anything else
            // runs: canonical's own derivation is the one piece of content
            // identity actually available here to tell the two apart.
            const canonicalEntry = perSession.find((source) => source.sessionId === canonicalSessionId)
            const canonicalSignal = canonicalEntry?.derived.signal ?? null
            // A reply can answer canonical's OWN footer between the
            // dismissal and this merge, leaving `canonicalSignal` null —
            // its transcript derives nothing current — while the stale
            // key sticks around (#1717 cold-review round 36, the gap in
            // the first pass at this exact fix: requiring a CURRENT
            // canonical signal to differ from the winner's meant an
            // ALREADY-ANSWERED canonical footer had nothing to compare
            // against and the key survived unexamined). Default to
            // stripping a colliding key; only a canonical signal whose
            // IDENTITY — not just its displayed content — matches the
            // winner's is positive evidence the key is actually FOR the
            // surviving occurrence, not a coincidence. Content equality
            // alone is not identity: two footers can share every
            // displayed field (status, note, author time) while a native
            // message id proves they are genuinely distinct occurrences
            // (the second pass at this fix compared content and still
            // missed exactly that case — #1717 cold-review round 36).
            // `notifySignalIdentity` already prefers that id when one
            // exists, falling back to content only when it does not, so
            // comparing identities subsumes the content comparison for
            // the one case content comparison is actually sound in.
            const canonicalAckKeyIsForWinner = canonicalSignal !== null
                && canonicalSignal.identity === winner.derived.signal.identity
            const staleCollision = !canonicalAckKeyIsForWinner
                && (canonicalEntry?.ackKeys ?? []).includes(winningKey)
            if (staleCollision && canonicalEntry) {
                const sanitizedKeys = canonicalEntry.ackKeys.filter((key) => key !== winningKey)
                const canonicalStored = this.store.sessions.getSessionByNamespace(canonicalSessionId, namespace)
                if (canonicalStored?.blockedAckAt != null) {
                    // Computed here, but NOT written here — see
                    // `pendingCanonicalAckEdit` below and this function's own
                    // "NOT committed yet" convention for `signal` (#1717
                    // cold-review round 36). Writing immediately committed
                    // the strip even when the caller's own merge later
                    // refused (e.g. source deletion blocked on an
                    // unconfirmed resume) — the canonical footer could then
                    // reappear on a cache refresh with no replacement ever
                    // actually applied, because nothing rolled the strip
                    // back when the merge it was computed for did not
                    // happen.
                    pendingCanonicalAckEdit = sanitizedKeys.length === 0
                        ? { kind: 'clear' }
                        : {
                            kind: 'set',
                            at: canonicalStored.blockedAckAt,
                            reason: canonicalStored.blockedAckReason ?? '',
                            keys: sanitizedKeys
                        }
                }
            }

            // Only the WINNER's own acknowledgement ever transfers — never
            // a sibling's, even one whose content happens to match (#1717
            // cold-review round 31, same reasoning as declining the
            // cross-session resolve above). The winner's own ack is the
            // one case identity is actually certain: it is the session's
            // own acknowledgement of its own signal, by construction, not
            // a content match across two distinct objects.
            //
            // Snapshotted here, not transferred here (#1717 cold-review
            // round 36): when canonical answered its OWN dismissed footer
            // (making `staleCollision` strip that key above) and the
            // winner is a DISTINCT, ALSO-dismissed footer sharing that
            // same coincidental key, writing the transfer eagerly — union
            // merging the winner's key into canonical's keys immediately
            // — and the strip as a separately-computed, deferred
            // snapshot of canonical's PRE-transfer keys raced each other:
            // applying the stale snapshot after the eager transfer wiped
            // out the very key the transfer had just legitimately added.
            // Reading the winner's ack now (before a source winner can be
            // deleted) but applying both in the fixed order strip-then-
            // transfer in `applyReconciledNotifyState` is what keeps them
            // from clobbering each other regardless of which one (if
            // either) actually has something to do.
            if (winner.sessionId !== canonicalSessionId && winner.ackKeys.length > 0) {
                const winnerStored = this.store.sessions.getSessionByNamespace(winner.sessionId, namespace)
                if (winnerStored) {
                    pendingAckTransfer = {
                        fromSessionId: winner.sessionId,
                        winningKey,
                        sourceSnapshot: {
                            blockedAckAt: winnerStored.blockedAckAt,
                            blockedAckKeys: winnerStored.blockedAckKeys,
                            blockedAckReason: winnerStored.blockedAckReason
                        }
                    }
                }
            }
        }

        return {
            signal: winner?.derived.signal ?? null,
            boundaryAt: winner?.derived.boundaryAt ?? Date.now(),
            authorCutoff: winner?.derived.authorCutoff ?? null,
            pendingCanonicalAckEdit,
            pendingAckTransfer
        }
    }

    /**
     * Commit a projection already computed by
     * `computeNotifyStateAcrossDuplicateSessions` (#1717).
     *
     * MUST run AFTER the merge finishes copying and emitting appended
     * transcript rows, never before: `emitImportedMessageEvents` replays
     * each copied row through live ingestion
     * (`SyncEngine.handleRealtimeEvent`'s `message-received` branch), which
     * unconditionally overwrites the session's notify signal from whatever
     * footer content that ONE row happens to carry — with no knowledge that
     * a correct, already-computed reconciliation already accounted for it.
     * Replaying a copied REPLY never undoes that (an imported row never goes
     * through the delivery-confirmation callback a real reply does), so an
     * answered blocker could resurface as blocked purely from replaying its
     * own already-resolved footer back through the live path. Committing
     * the precomputed projection last makes it the final word regardless of
     * what the replay touched.
     *
     * Also applies `pendingCanonicalAckEdit` when present, for the same
     * reason and at the same point: a caller must not reach here unless
     * the merge it was computed for actually succeeded (#1717 cold-review
     * round 36).
     */
    applyReconciledNotifyState(
        sessionId: string,
        namespace: string,
        computed: {
            signal: { status: string; at: number; note: string | null; receivedAt?: number | null } | null
            boundaryAt: number | null
            authorCutoff: number | null
            pendingCanonicalAckEdit?:
                | { kind: 'clear' }
                | { kind: 'set'; at: number; reason: string; keys: string[] }
                | null
            pendingAckTransfer?: {
                fromSessionId: string
                winningKey: string
                sourceSnapshot: { blockedAckAt: number | null; blockedAckKeys: string[] | null; blockedAckReason: string | null }
            } | null
        }
    ): void {
        this.sessionCache.replaceNotifyAfterTruncate(
            sessionId,
            computed.signal,
            computed.boundaryAt ?? Date.now(),
            computed.authorCutoff
        )
        if (computed.pendingCanonicalAckEdit?.kind === 'clear') {
            this.store.sessions.clearSessionBlockedAck(sessionId, namespace)
        } else if (computed.pendingCanonicalAckEdit?.kind === 'set') {
            const edit = computed.pendingCanonicalAckEdit
            this.store.sessions.setSessionBlockedAck(sessionId, {
                at: edit.at,
                reason: edit.reason,
                keys: edit.keys
            }, namespace)
        }
        // Strip BEFORE transfer, never the reverse: both can touch the
        // SAME coincidental key when canonical answered its own dismissed
        // footer and the winner is a distinct, also-dismissed footer
        // sharing that key. Applying the strip first, against canonical's
        // pre-transfer keys, then letting the transfer's own fresh read
        // union the winner's keys back in — reading canonical's keys
        // AFTER the strip rather than before — is what keeps the winner's
        // legitimate key from being removed by a strip that was computed
        // before the transfer added it (#1717 cold-review round 36).
        if (computed.pendingAckTransfer) {
            const transfer = computed.pendingAckTransfer
            this.transferBlockedAck(
                transfer.fromSessionId,
                sessionId,
                namespace,
                new Map([[transfer.winningKey, transfer.winningKey]]),
                transfer.sourceSnapshot
            )
        }
    }

    private resolveOnlineMachineForSession(
        session: Session,
        namespace: string,
        options?: { strictMachineId?: boolean }
    ): Machine | null {
        const onlineMachines = this.machineCache.getOnlineMachinesByNamespace(namespace)
        if (session.metadata?.machineId) {
            const exact = onlineMachines.find((machine) => machine.id === session.metadata?.machineId)
            if (exact) return exact
            if (options?.strictMachineId) return null
        }
        if (session.metadata?.host) {
            const hostMatch = onlineMachines.find((machine) => machine.metadata?.host === session.metadata?.host)
            if (hostMatch) return hostMatch
        }
        return null
    }

    /**
     * Inactive sessions no longer have a session-scoped CLI socket, but their
     * recorded machine may still have the long-lived runner online. In that
     * case the runner can serve the current workspace without reviving the
     * agent or taking a snapshot. Keep this gate strict: only an inactive row
     * with matching machine metadata and the new read-only capability may use
     * the fallback.
     */
    private getInactiveWorkspaceFallback(sessionId: string): { machineId: string; cwd: string } | null {
        const session = this.sessionCache.getSession(sessionId)
        const machineId = session?.metadata?.machineId
        const cwd = session?.metadata?.path
        if (!session || session.active || !machineId || !cwd) {
            return null
        }

        const machine = this.resolveOnlineMachineForSession(session, session.namespace, { strictMachineId: true })
        if (!machine?.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.WorkspaceFileAccess)) {
            return null
        }

        return { machineId: machine.id, cwd }
    }

    private async withInactiveWorkspaceFallback<T>(
        sessionId: string,
        originalError: unknown,
        action: (fallback: { machineId: string; cwd: string }) => Promise<T>
    ): Promise<T> {
        if (!(originalError instanceof RpcTargetMissingError)) {
            throw originalError
        }

        const fallback = this.getInactiveWorkspaceFallback(sessionId)
        if (!fallback) {
            throw originalError
        }

        try {
            return await action(fallback)
        } catch (fallbackError) {
            // An older runner may be online but not implement this capability
            // yet. Preserve the original session-RPC diagnostic in that case;
            // real fallback errors still propagate normally.
            if (fallbackError instanceof RpcTargetMissingError) {
                throw originalError
            }
            throw fallbackError
        }
    }

    async getCursorChatStoreStatus(sessionId: string, namespace: string): Promise<CursorChatStoreStatusResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const metadata = access.session.metadata
        const nativeSessionId = getNativeSessionId(metadata, metadata?.flavor)
        if (getNativeChatStore(metadata?.flavor) !== 'cursor' || !metadata?.path || !nativeSessionId) {
            return {
                type: 'error',
                message: 'Cursor resume metadata is unavailable',
                code: 'resume_unavailable'
            }
        }

        const targetMachine = this.resolveOnlineMachineForSession(
            access.session,
            namespace,
            { strictMachineId: true }
        )
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        try {
            const status = await this.rpcGateway.getCursorChatStoreStatus(
                targetMachine.id,
                metadata.path,
                nativeSessionId,
                metadata.homeDir
            )
            return { type: 'success', status }
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to inspect Cursor chat store',
                code: 'probe_failed'
            }
        }
    }

    getSessionsByNamespace(namespace: string): Session[] {
        return this.sessionCache.getSessionsByNamespace(namespace)
    }

    searchSessionContent(
        query: string,
        namespace: string,
        limit: number = 50,
        sessionIds?: readonly string[]
    ): MessageContentSearchMatch[] {
        return this.store.messages.searchContent(query, namespace, limit, sessionIds)
    }

    searchSessionContentMatches(
        query: string,
        namespace: string,
        sessionId: string,
        limit: number = 500
    ): SessionMessageContentSearchResult {
        return this.store.messages.searchContentInSession(query, namespace, sessionId, limit)
    }

    hasPotentiallyIncompleteSessionContent(
        namespace: string,
        query: string,
        sessionIds?: readonly string[]
    ): boolean {
        return this.store.messages.hasPotentiallyIncompleteContent(namespace, query, sessionIds)
    }

    setSessionPinned(sessionId: string, pinned: boolean): void {
        this.sessionCache.setSessionPinned(sessionId, pinned)
    }

    setSessionPinMode(sessionId: string, mode: 'none' | 'project' | 'global'): void {
        this.sessionCache.setSessionPinMode(sessionId, mode)
    }

    getFutureScheduledMessageCounts(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return this.store.messages.countFutureScheduledBySessionIds(sessionIds, now)
    }

    getNextScheduledAtBySessionIds(sessionIds: string[], now: number = Date.now()): Map<string, number> {
        return this.store.messages.minFutureScheduledAtBySessionIds(sessionIds, now)
    }

    getSession(sessionId: string): Session | undefined {
        return this.sessionCache.getSession(sessionId) ?? this.sessionCache.refreshSession(sessionId) ?? undefined
    }

    /** A prompt due now that the agent has not taken yet. */
    hasQueuedPrompt(sessionId: string): boolean {
        return this.store.messages.getImmediateQueuedLocalMessages(sessionId).length > 0
    }

    getSessionByNamespace(sessionId: string, namespace: string): Session | undefined {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session || session.namespace !== namespace) {
            return undefined
        }
        return session
    }

    /**
     * Session lookup for route handlers. With `followRedirects`, a merged-away
     * id resolves to its surviving session and callers must continue with the
     * returned `sessionId`; only clients that rebind to that id opt in (CLI
     * REST always; web via FOLLOW_SESSION_REDIRECTS_HEADER).
     */
    resolveSessionAccess(
        sessionId: string,
        namespace: string,
        opts?: { followRedirects?: boolean }
    ): { ok: true; sessionId: string; session: Session } | { ok: false; reason: 'not-found' | 'access-denied' } {
        return opts?.followRedirects
            ? this.sessionCache.resolveSessionAccessFollowingRedirects(sessionId, namespace)
            : this.sessionCache.resolveSessionAccess(sessionId, namespace)
    }

    /** Follow job-owner redirects after merge/dedup (tiann/hapi#1404 cold review). */
    resolveAttachedJobSessionId(sessionId: string, namespace: string): string {
        return this.sessionCache.resolveAttachedJobSessionId(sessionId, namespace)
    }

    /** Follow dual-running same-key remaps after merge (tiann/hapi#1404). */
    resolveAttachedJobKey(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string
    ): string {
        return this.sessionCache.resolveAttachedJobKey(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace
        )
    }

    /**
     * PUT path: follow existing remaps, or allocate one when a redirected late
     * registration would overwrite a different running generation.
     */
    resolveAttachedJobKeyForUpsert(
        requestedSessionId: string,
        ownerSessionId: string,
        jobKey: string,
        namespace: string,
        incomingRunId: string | undefined
    ): string {
        return this.sessionCache.resolveAttachedJobKeyForUpsert(
            requestedSessionId,
            ownerSessionId,
            jobKey,
            namespace,
            incomingRunId
        )
    }

    getActiveSessions(): Session[] {
        return this.sessionCache.getActiveSessions()
    }

    getMachines(): Machine[] {
        return this.machineCache.getMachines()
    }

    getMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getMachinesByNamespace(namespace)
    }

    getMachine(machineId: string): Machine | undefined {
        return this.machineCache.getMachine(machineId)
    }

    getMachineByNamespace(machineId: string, namespace: string): Machine | undefined {
        return this.machineCache.getMachineByNamespace(machineId, namespace)
    }

    getOnlineMachines(): Machine[] {
        return this.machineCache.getOnlineMachines()
    }

    getOnlineMachinesByNamespace(namespace: string): Machine[] {
        return this.machineCache.getOnlineMachinesByNamespace(namespace)
    }

    async renameMachine(machineId: string, displayName: string): Promise<void> {
        return this.machineCache.renameMachine(machineId, displayName)
    }

    getMessagesPage(
        sessionId: string,
        options: {
            limit: number
            before?: { at: number; seq: number } | null
            after?: { at: number; seq: number } | null
            until?: { at: number; seq: number } | null
            epoch?: number | null
        }
    ): MessagesResponse {
        return this.messageService.getMessagesPage(sessionId, options)
    }

    getMessageContext(sessionId: string, messageId: string): MessageContextResponse | null {
        return this.messageService.getMessageContext(sessionId, messageId)
    }

    getQueuedState(sessionId: string, localIds: string[]): QueuedStateResponse {
        return this.messageService.getQueuedState(sessionId, localIds)
    }

    getSessionExport(sessionId: string, session: Session, options?: { force?: boolean }): HapiSessionExportResult {
        return this.messageService.getSessionExport(sessionId, session, options)
    }

    getDeliverableMessagesAfter(sessionId: string, options: { afterSeq: number; limit: number; now: number }): DecryptedMessage[] {
        if (this.openCodeRewindPending(sessionId)) return []
        return this.messageService.getDeliverableMessagesAfter(sessionId, options)
    }

    handleRealtimeEvent(event: SyncEvent): void {
        if (event.type === 'session-updated' && event.sessionId) {
            // Closes the second half of #884: when a CLI handler emits a
            // structured patch (todos / teamState / metadata / agentState),
            // apply it in place and forward the patch as-is. This skips both
            // the DB re-read AND the full-Session SSE broadcast that the
            // legacy no-data path went through. Web clients hit
            // getSessionPatch's truthy path and patch the cache instead of
            // falling through to the per-session REST invalidation that drove
            // the refetch storm.
            //
            // `applySessionPatch` MUTATES the cached Session in place (it
            // reassigns `session.metadata = patch.metadata.value`), so we
            // MUST snapshot the metadata reference BEFORE calling it.
            // Reading `before?.metadata` after the mutation would see the
            // new value and `hasSameAgentSessionIds` would always return
            // true — breaking the dedup-on-metadata-id-change trigger that
            // the legacy `refreshSession` path got for free (refresh
            // REPLACES the cache entry, leaving the old object reference
            // intact for the caller). Use the snapshot for BOTH branches
            // so the comparison contract is identical.
            const before = this.sessionCache.getSession(event.sessionId)
            const beforeMetadata = before?.metadata ?? null
            // `applySessionPatch` mutates the cached session in place; snapshot what
            // receipts watch before it runs.
            const beforeWatched = this.snapshotWatchedState(before)
            const patchApplied = event.data
                ? this.sessionCache.applySessionPatch(event.sessionId, event.data, event.namespace)
                : false

            if (patchApplied) {
                this.eventPublisher.emit(event)
                const after = this.sessionCache.getSession(event.sessionId)
                this.reconcileSteerDeliveryOwner(beforeMetadata, after)
                this.observeWatchedState(event.sessionId, beforeWatched, after)
                this.reconcilePendingClaudeRewind(after)
                if (after?.metadata && !this.hasSameAgentSessionIds(beforeMetadata, after.metadata)) {
                    if (!this.canRunCursorDedup(after)) {
                        return
                    }
                    void this.sessionCache.deduplicateByAgentSessionId(event.sessionId).catch(() => {
                        // best-effort: dedup failure is harmless, web-side safety net hides remaining duplicates
                    })
                }
                return
            }

            // No-data event (or data we can't apply directly, e.g. full
            // Session payload from a different emitter): fall back to the
            // legacy refresh-from-DB-and-broadcast path.
            this.sessionCache.refreshSession(event.sessionId)
            const after = this.sessionCache.getSession(event.sessionId)
            this.reconcileSteerDeliveryOwner(beforeMetadata, after)
            this.observeWatchedState(event.sessionId, beforeWatched, after)
            this.reconcilePendingClaudeRewind(after)
            if (after?.metadata && !this.hasSameAgentSessionIds(beforeMetadata, after.metadata)) {
                if (!this.canRunCursorDedup(after)) {
                    return
                }
                void this.sessionCache.deduplicateByAgentSessionId(event.sessionId).catch(() => {
                    // best-effort: dedup failure is harmless, web-side safety net hides remaining duplicates
                })
            }
            return
        }

        if (event.type === 'machine-updated' && event.machineId) {
            // Connect publishes machine-update-state (active=1 in SQLite) before the
            // first heartbeat. Requeue here so wake recovery is not skipped when
            // handleMachineAlive later sees wasActive already true.
            const wasActive = this.machineCache.getMachine(event.machineId)?.active === true
            const refreshed = this.machineCache.refreshMachine(event.machineId)
            const nowActive = refreshed?.active === true
            if (!wasActive && nowActive) {
                this.requeuePendingJobTerminalWakes()
                // And receipts that were waiting for a session on it.
                this.receiptService?.retryPending()
            }
            return
        }

        if (event.type === 'machine-agy-models-updated' && event.machineId) {
            // The runner just reported its agy catalog moved; drop the
            // cached list so the web's event-driven refetch sees it cold.
            this.modelListCache.release(event.machineId)
            this.eventPublisher.emit(event)
            return
        }

        if (event.type === 'message-received' && event.sessionId) {
            if (!this.getSession(event.sessionId)) {
                this.sessionCache.refreshSession(event.sessionId)
            }
            this.sessionCache.syncReadState(event.sessionId)
        }

        // Emit chat updates before ledger capture so SSE is not blocked on
        // synchronous SQLite ingest (cold review m5).
        this.eventPublisher.emit(event)

        if (event.type === 'message-received' && event.sessionId && 'message' in event && event.message) {
            if (extractMessageEventType(event) === 'ready') {
                this.titleTurnCompletedIds.add(event.sessionId)
                void this.automaticTitleSuggestionService.onTurnCompleted(event.sessionId)
                // The `ready` row and the reply before it are already in the transcript when
                // this event is handled (the socket handler writes before it emits).
                this.receiptService?.onTurnEndMarker(event.sessionId as string)
            } else if (this.titleTurnCompletedIds.has(event.sessionId) && !this.getSession(event.sessionId)?.thinking) {
                void this.automaticTitleSuggestionService.onTurnCompleted(event.sessionId)
            }

            // A2A P3: well-formed AGENT_NOTIFY_SUMMARY → work-graph work_ad.
            // Capture is independent of chat display settings (#1462/#1464).
            const session = this.getSession(event.sessionId)
            if (session) {
                // #1717: stamp the footer onto the session first, so the
                // blocked session-list chrome is not hostage to work-graph
                // validation bounds failing on the same message.
                const notifySignal = extractSessionNotifySignal(
                    event.message.content,
                    event.message.createdAt
                )
                if (notifySignal) {
                    // Hub arrival is what the delivery boundary is compared
                    // against — the footer's own timestamp is the runner's
                    // clock, and a position is reusable and merge-renumbered.
                    this.sessionCache.setSessionLastNotify(session.id, {
                        ...notifySignal,
                        receivedAt: messageReceivedAt(event.message)
                    })
                }

                try {
                    ingestNotifySummaryFromMessage({
                        store: this.store,
                        namespace: session.namespace,
                        sessionId: session.id,
                        messageId: event.message.id,
                        content: event.message.content,
                        ts: event.message.createdAt,
                        ownerUserId: this.hubOwnerUserId,
                        flavor: session.metadata?.flavor ?? null
                    })
                } catch (error) {
                    console.error('[work-graph] notify ingest failed', error)
                }
            }
        }
    }

    handleSessionAlive(payload: {
        sid: string
        time: number
        thinking?: boolean
        mode?: 'local' | 'remote'
        permissionMode?: PermissionMode
        model?: string | null
        modelReasoningEffort?: string | null
        effort?: string | null
        serviceTier?: string | null
        collaborationMode?: CodexCollaborationMode
    }): void {
        const before = this.sessionCache.getSession(payload.sid) ?? this.sessionCache.refreshSession(payload.sid)
        // A buffered keepalive is not a reopen. Hub-archived rows can only be
        // revived after clearSessionArchiveMetadata; self-archived CLIs keep
        // their existing reconnect path. Drop before replaying queued prompts.
        if (before?.metadata?.lifecycleState === 'archived' && before.metadata.archivedBy === 'hub') return
        const wasActive = before?.active === true
        const wasThinking = before?.thinking === true
        if (!wasThinking && payload.thinking === true) {
            this.automaticTitleSuggestionService.onTurnStarted(payload.sid)
        }
        this.sessionCache.handleSessionAlive(payload)
        // Every heartbeat is the session reporting itself; receipts may only conclude from these. The thinking
        // flag is the one the session sent: the cache keeps its own true for 15 s after a message is queued, for
        // the spinner, and a turn end read from that would come 15 s after every ping.
        const reported = this.sessionCache.getSession(payload.sid)
        this.receiptService?.observe(payload.sid, {
            thinking: payload.thinking === true,
            active: reported?.active === true,
            ...(reported ? sessionWork(reported) : { blocked: false, background: false })
        })
        if (wasThinking && !this.sessionCache.getSession(payload.sid)?.thinking) {
            this.titleTurnCompletedIds.add(payload.sid)
            void this.automaticTitleSuggestionService.onTurnCompleted(payload.sid)
        }
        this.messageService.replayImmediateQueuedMessages(payload.sid)
        this.triggerDedupIfNeeded(payload.sid)
        // First inactive → active: catch toggles while inactive (fanout is
        // active-only). Also retry sessions whose prior fanout/rollback RPC failed.
        if (!wasActive || this.pendingAutoBridgeReconcile.has(payload.sid)) {
            void this.reconcileCursorAutoBridgeSetting(payload.sid)
        }
    }

    handleSessionReady(payload: { sid: string; time: number }): void {
        const session = this.sessionCache.getSession(payload.sid)
        if (getForkChild(session?.metadata?.flavor)?.binding === 'opencode-checkpoint' && session?.metadata?.opencodeForkPending) {
            if (session.metadata.conversationHistoryDiverged
                || session.metadata.opencodeHistoryCheckpoint?.sessionId !== session.metadata.opencodeSessionId
                || session.metadata.opencodeHistoryCheckpoint?.localMessageIds?.length !== 0
                || session.metadata.opencodeHistoryCheckpoint?.localPublicationPending) return
            try {
                this.completeOpencodeForkValidation(payload.sid, session.namespace)
            } catch {
                return
            }
        }
        this.sessionReadyIds.add(payload.sid)
        if (session?.active && session.metadata?.codexResumePending
            && session.metadata.codexResumePending.nativeSessionId === session.metadata.codexSessionId) {
            this.writeCodexResumePending(session.id, session.namespace, undefined)
            // Its wakes may have used up their retries while the start was unconfirmed.
            this.retryDeferredJobWakes(session.id)
        }
        if (session?.metadata?.piResumeAttempt) {
            void this.writePiResumeAttempt(payload.sid, session.namespace, null)
                .then(() => {
                    this.piResumeQuarantinedIds.delete(payload.sid)
                    this.triggerDedupIfNeeded(payload.sid)
                })
                .catch(() => {})
        }
        // session-ready fires after set-session-config is registered (alive can
        // race earlier). Re-read under the same lock as Settings fanout.
        void this.reconcileCursorAutoBridgeSetting(payload.sid)
        this.triggerDedupIfNeeded(payload.sid)
    }

    /** @internal test hook — hub settings dataDir without createConfiguration(). */
    setSettingsDataDirForTests(dataDir: string | null): void {
        this.settingsDataDirForTests = dataDir
    }

    /**
     * Owner hub setting changed: push to every active default-namespace Cursor CLI.
     * Serialized with first-activation / session-ready reconcile.
     */
    async fanoutAutoBridgeTransientModelErrors(enabled: boolean): Promise<void> {
        await this.withAutoBridgeConfigLock(async () => {
            await this.pushAutoBridgeSettingToActiveCursorSessions(enabled)
        })
    }

    /**
     * Persist the owner auto-bridge pref and fanout under one lock so concurrent
     * Settings PUTs cannot interleave disk write / rollback / RPC push.
     */
    async applyAutoBridgeTransientModelErrorsSetting(
        dataDir: string,
        enabled: boolean
    ): Promise<void> {
        await this.withAutoBridgeConfigLock(async () => {
            const previous = await readAutoBridgeTransientModelErrorsEnabled(dataDir)
            await writeAutoBridgeTransientModelErrorsEnabled(dataDir, enabled)
            try {
                await this.pushAutoBridgeSettingToActiveCursorSessions(enabled)
            } catch (error) {
                await writeAutoBridgeTransientModelErrorsEnabled(dataDir, previous)
                await this.pushAutoBridgeSettingToActiveCursorSessions(previous).catch(() => {})
                throw error
            }
        })
    }

    private async pushAutoBridgeSettingToActiveCursorSessions(enabled: boolean): Promise<void> {
        const targets = this.sessionCache.getSessions().filter(
            (session) => session.active
                && session.namespace === 'default'
                && session.metadata?.flavor === 'cursor'
        )
        const results = await Promise.allSettled(
            targets.map((session) => this.rpcGateway.requestSessionConfig(session.id, {
                autoBridgeTransientModelErrors: enabled
            }))
        )
        results.forEach((result, index) => {
            const id = targets[index]!.id
            if (result.status === 'rejected') {
                this.pendingAutoBridgeReconcile.add(id)
            } else {
                this.pendingAutoBridgeReconcile.delete(id)
            }
        })
        if (results.some((result) => result.status === 'rejected')) {
            throw new Error('Failed to update every active Cursor session')
        }
    }

    /**
     * Push the current owner hub auto-bridge pref to one Cursor CLI.
     * Best-effort: never throws into the socket path.
     */
    async reconcileCursorAutoBridgeSetting(sessionId: string): Promise<void> {
        try {
            await this.withAutoBridgeConfigLock(async () => {
                const session = this.sessionCache.getSession(sessionId)
                    ?? this.sessionCache.refreshSession(sessionId)
                if (!session) {
                    return
                }
                if (session.namespace !== 'default' || session.metadata?.flavor !== 'cursor') {
                    return
                }
                const dataDir = this.resolveSettingsDataDir()
                if (!dataDir) {
                    return
                }
                const enabled = await readAutoBridgeTransientModelErrorsEnabled(dataDir)
                await this.rpcGateway.requestSessionConfig(sessionId, {
                    autoBridgeTransientModelErrors: enabled
                })
                this.pendingAutoBridgeReconcile.delete(sessionId)
            })
        } catch (error) {
            this.pendingAutoBridgeReconcile.add(sessionId)
            console.warn(
                `[sync] failed to reconcile auto-bridge setting for session ${sessionId}`,
                error
            )
        }
    }

    private withAutoBridgeConfigLock<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.autoBridgeConfigTail.then(fn, fn)
        this.autoBridgeConfigTail = run.then(() => undefined, () => undefined)
        return run
    }

    private resolveSettingsDataDir(): string | null {
        if (this.settingsDataDirForTests) {
            return this.settingsDataDirForTests
        }
        try {
            return getConfiguration().dataDir
        } catch {
            return null
        }
    }

    clearQueuedThinkingGrace(sessionId: string): void {
        this.sessionCache.clearQueuedThinkingGrace(sessionId)
    }

    private reconcileSteerDeliveryOwner(before: Session['metadata'], after: Session | undefined): void {
        const current = after?.metadata
        if (!before || !current || !ownsSingleWorkerSteerDelivery(before.flavor)
            || current.flavor !== before.flavor) return
        // Steer admission closes before an existing request finishes draining.
        // Only replacement of the owning worker ends its confirmation lease.
        if (before.machineId !== current.machineId || before.hostPid !== current.hostPid
            || before.hostStartMarker !== current.hostStartMarker) {
            this.markSteerDispatchesUncertain(after)
        }
    }

    private markSteerDispatchesUncertain(session: Session | undefined): void {
        // These launchers own confirmation through a single worker. Shared-client
        // runtimes have separate delivery ownership and are not fenced here.
        if (!session || !ownsSingleWorkerSteerDelivery(session.metadata?.flavor)) return
        const localIds = this.store.messages.markDispatchingMessagesIndeterminate(session.id)
        if (localIds.length > 0) {
            this.eventPublisher.emit({ type: 'messages-indeterminate', sessionId: session.id, localIds })
        }
    }

    private abortReservedClear(before: Session | undefined): void {
        if (before?.metadata?.opencodeClearOperation?.state === 'reserved') {
            const operation = before.metadata.opencodeClearOperation
            if (this.transitionClearOperation(before.id, before.namespace, operation, 'abort-needed')) {
                this.abortOpenCodeClearSession(before.id, before.namespace, operation.replacementSessionId, 'abort-needed')
            }
        }
    }

    handleSessionEnd(payload: { sid: string; time: number; reason?: SessionEndReason }): void {
        // A session's unanswered steers die with it; nothing can confirm them.
        forgetSessionSteerSentAt(payload.sid)
        const before = this.sessionCache.getSession(payload.sid)
        if (payload.reason !== 'cleared') this.abortReservedClear(before)
        const ownsPiAttempt = before?.metadata?.piResumeAttempt !== undefined
        const ownsPtyAttempt = before?.metadata?.ptyResumeAttempt !== undefined
        const isPiAttemptChild = this.sessionCache.getSessions().some(
            (session) => session.metadata?.piResumeAttempt?.childSessionId === payload.sid
        )
        const restorePiArchive = ownsPiAttempt && !this.sessionReadyIds.has(payload.sid)
        const restorePtyArchive = ownsPtyAttempt && !this.sessionReadyIds.has(payload.sid)
        const isCursorAcp = before?.metadata?.flavor === 'cursor'
            && before.metadata.cursorSessionProtocol === 'acp'
        const shouldRetryDedup = !ownsPiAttempt && !isPiAttemptChild && (!isCursorAcp || this.sessionReadyIds.has(payload.sid))

        this.sessionCache.handleSessionEnd(payload)
        // Ending the session is the last turn boundary: settle what waits on this one.
        this.receiptService?.onSessionEnded(payload.sid)
        this.markSteerDispatchesUncertain(this.sessionCache.getSession(payload.sid))
        // ACP flavors (dsh, kimi, cursor, copilot, agy) emit no claude-style
        // ready event, so a turn whose thinking transition was never observed
        // stays open forever — production traces show a quarter of short-lived
        // dsh sessions ending with titleSuggestionTurn.completed=false and no
        // title at all. Ending the session is the last reliable turn boundary,
        // so run the best-effort title fallback for every reason, not just
        // clean completions. Generation itself stays gated on the store rows
        // (answered prompt), so an aborted turn yields no title, not a wrong
        // one.
        this.titleTurnCompletedIds.add(payload.sid)
        void this.automaticTitleSuggestionService.onTurnCompleted(payload.sid)
        this.eventPublisher.emit({
            type: 'session-ended',
            sessionId: payload.sid,
            reason: payload.reason
        })
        // Retry dedup now that this session is inactive — a prior dedup may have
        // skipped it because it was still active at the time. Cursor ACP rows that
        // never reached session-ready must not dedup-merge the original on failure.
        if (shouldRetryDedup) {
            this.triggerDedupIfNeeded(payload.sid)
        }
        this.sessionReadyIds.delete(payload.sid)
        this.piResumeQuarantinedIds.delete(payload.sid)
        this.piUnexpectedTempOriginalIds.delete(payload.sid)
        if (ownsPiAttempt || isPiAttemptChild) {
            void this.clearPiAttemptForEndedSession(payload.sid, restorePiArchive)
        }
        if (ownsPtyAttempt) {
            void this.writePtyResumeAttempt(payload.sid, before!.namespace, null, restorePtyArchive).catch(() => {})
        }

        // Notify agent-terminal subscribers so the web UI shows a clear
        // termination message instead of staying connected with stale output.
        if (typeof this.io.of === 'function') {
            this.io.of('/terminal').to(`agent-session:${payload.sid}`).emit('agent-terminal:output', {
                sessionId: payload.sid,
                terminalId: 'agent',
                data: '\r\n[Session terminated]\r\n'
            })
        }
        clearAgentTerminalBuffer(payload.sid)
    }

    /**
     * A runner reported that one of its child processes exited without the
     * CLI's normal session-end handshake (crash, SIGKILL, OOM). Accept the
     * notice only while the reported OS generation still owns the session, so
     * a late notice about a replaced process cannot flip a session that was
     * already resumed elsewhere. Accepted notices reuse the existing crash
     * path: active/thinking clear immediately, the row stays unarchived and
     * resumable, and no second lifecycle event fires for an already-ended row.
     */
    handleSessionChildExited(payload: {
        machineId: string
        namespace: string
        sid: string
        pid: number
        processStartMarker?: string
        time: number
    }): boolean {
        const session = this.sessionCache.getSessionByNamespace(payload.sid, payload.namespace)
        if (!session) return false
        if (session.metadata?.machineId !== payload.machineId) return false
        if (session.metadata?.hostPid !== payload.pid) return false
        // A marker on either side binds the notice to one process generation:
        // only an exact match proves the dying process is the registered owner.
        // When BOTH sides lack a marker (the CLI's start-marker probe can fail),
        // a pid-only match must still reject a notice older than the current
        // owner's registration — a reused pid's late notice would otherwise
        // deactivate the new owner. lifecycleStateSince is written by the CLI
        // together with hostPid on every (re)spawn of the row.
        const ownerStartMarker = session.metadata?.hostStartMarker
        if (ownerStartMarker !== undefined || payload.processStartMarker !== undefined) {
            if (ownerStartMarker !== payload.processStartMarker) return false
        } else {
            const ownerRegisteredAt = session.metadata?.lifecycleStateSince
            if (ownerRegisteredAt === undefined || payload.time < ownerRegisteredAt) return false
        }
        // The CLI may have lost session-end while disconnected from the Hub.
        if (session.metadata.flavor === 'opencode' && session.metadata.opencodeSessionId && session.agentState?.controlledByUser !== true) {
            this.sweepImmediateQueuedOnSessionEnd(session.id, payload.time, true)
        }
        if (!session.active && !session.thinking) return false
        this.handleSessionEnd({ sid: session.id, time: payload.time, reason: 'error' })
        return true
    }

    handleBackgroundTasks(sessionId: string, tasks: BackgroundTask[]): void {
        // A CLI repeats its list on reconnect, also when the hub archived it meanwhile.
        const metadata = this.sessionCache.getSession(sessionId)?.metadata
        if (metadata?.lifecycleState === 'archived' && metadata.archivedBy === 'hub') return
        this.sessionCache.setBackgroundTasks(sessionId, tasks)
    }

    updateReadState(sessionId: string, namespace: string, request: SessionReadStateRequest) {
        const result = this.store.sessions.updateReadState(sessionId, namespace, request)
        if (result?.status === 'ok') this.sessionCache.syncReadState(sessionId)
        return result
    }

    recordSessionActivity(sessionId: string, updatedAt: number): void {
        this.sessionCache.recordSessionActivity(sessionId, updatedAt)
    }

    /**
     * tiann/hapi#1820: any message on the wire is agent progress, whichever
     * side authored it. Separate from `recordSessionActivity`, which also
     * bumps `updatedAt` and is deliberately restricted to human turns so the
     * session list keeps ordering by human interaction.
     */
    recordAgentProgress(sessionId: string, at: number): void {
        this.sessionCache.recordAgentProgress(sessionId, at)
    }

    /**
     * tiann/hapi#893 (scratchlist v2). Read-side: list entries for a
     * session. Auth / namespace check is the route layer's job (via
     * `requireSessionFromParam`); by the time we get here the caller
     * already proved access.
     */
    listScratchlistEntries(sessionId: string): Array<{
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    }> {
        return this.store.scratchlist.list(sessionId).map((row) => ({
            entryId: row.entryId,
            text: row.text,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            attachments: row.attachments,
        }))
    }

    countScratchlistEntries(sessionId: string): number {
        return this.store.scratchlist.count(sessionId)
    }

    getScratchlistSessionIdsByNamespace(namespace: string): string[] {
        return this.store.scratchlist.listSessionIdsByNamespace(namespace)
    }

    sumScratchlistAttachmentBytes(sessionId: string): number {
        return this.store.scratchlist.sumAttachmentBytes(sessionId)
    }

    /**
     * Read a single entry by id. The route layer uses this to short-
     * circuit duplicate POSTs (migration retry) BEFORE running the
     * server-side cap check; otherwise an idempotent retry against a
     * session that has hit `SCRATCHLIST_MAX_ENTRIES` would 409 when it
     * should 200 with the existing row.
     */
    getScratchlistEntry(
        sessionId: string,
        entryId: string
    ): {
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    } | null {
        const row = this.store.scratchlist.get(sessionId, entryId)
        if (!row) return null
        return {
            entryId: row.entryId,
            text: row.text,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            attachments: row.attachments,
        }
    }

    /**
     * Insert a scratchlist entry. Returns the canonical row on success
     * (so the route layer can serialise it without a follow-up read).
     * Emits a `session-updated` SSE patch carrying `scratchlistUpdatedAt`
     * so other clients viewing the same session refetch.
     *
     * `outcome: 'duplicate'` covers the migration path's idempotency:
     * the web client may retry pushing a localStorage entry after a
     * partial failure; the second attempt should be a no-op rather than
     * a hard error. Route layer maps duplicate → 200/conflict per its
     * own contract; this layer just reports it.
     */
    createScratchlistEntry(
        sessionId: string,
        text: string,
        options?: {
            entryId?: string
            createdAt?: number
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): {
        outcome: 'created' | 'duplicate'
        entry: {
            entryId: string
            text: string
            createdAt: number
            updatedAt: number
            attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    } | { outcome: 'session-not-found' } {
        const result = this.store.scratchlist.create(sessionId, text, options)
        if (result.outcome === 'session-not-found') {
            return result
        }
        if (result.outcome === 'created') {
            this.sessionCache.emitScratchlistChanged(sessionId, result.entry.updatedAt)
        }
        return {
            outcome: result.outcome,
            entry: {
                entryId: result.entry.entryId,
                text: result.entry.text,
                createdAt: result.entry.createdAt,
                updatedAt: result.entry.updatedAt,
                attachments: result.entry.attachments,
            }
        }
    }

    updateScratchlistEntry(
        sessionId: string,
        entryId: string,
        patch: {
            text?: string
            attachments?: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
        }
    ): {
        entryId: string
        text: string
        createdAt: number
        updatedAt: number
        attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    } | null {
        const updated = this.store.scratchlist.update(sessionId, entryId, patch)
        if (!updated) return null
        this.sessionCache.emitScratchlistChanged(sessionId, updated.updatedAt)
        return {
            entryId: updated.entryId,
            text: updated.text,
            createdAt: updated.createdAt,
            updatedAt: updated.updatedAt,
            attachments: updated.attachments,
        }
    }

    deleteScratchlistEntry(sessionId: string, entryId: string): boolean {
        const existing = this.store.scratchlist.get(sessionId, entryId)
        const removed = this.store.scratchlist.delete(sessionId, entryId)
        if (removed && existing) {
            // Attachment ids may be shared across entries (direct REST).
            // Only delete blobs that no remaining entry still references.
            const remainingIds = new Set(
                this.store.scratchlist
                    .list(sessionId)
                    .flatMap((entry) => entry.attachments.map((att) => att.id))
            )
            const orphaned = existing.attachments.filter((att) => !remainingIds.has(att.id))
            if (orphaned.length > 0) {
                void import('../scratchlistAttachments/storage').then(({ deleteScratchlistAttachmentFiles, getHapiHomeDir }) =>
                    deleteScratchlistAttachmentFiles(getHapiHomeDir(), orphaned)
                )
            }
            this.sessionCache.emitScratchlistChanged(sessionId, Date.now())
        }
        return removed
    }

    listSessionJobs(sessionId: string) {
        return this.store.sessionJobs.list(sessionId).map((job) => toAttachedJob(job))
    }

    getPrimaryAttachedJob(sessionId: string) {
        return this.store.sessionJobs.getPrimaryRunning(sessionId)
    }

    getPrimaryAttachedJobsBySessionIds(sessionIds: string[]) {
        return this.store.sessionJobs.getPrimaryRunningBySessionIds(sessionIds)
    }

    /** Move outliving jobs + redirects onto another session (pre-delete). */
    transferAttachedJobs(fromSessionId: string, toSessionId: string, namespace: string): void {
        this.sessionCache.transferAttachedJobs(fromSessionId, toSessionId, namespace)
    }

    /** The next turn is maintenance, so it must not clear the footer (#1717). */
    markMaintenanceTurn(sessionId: string): void {
        this.sessionCache.markMaintenanceTurn(sessionId)
    }

    /** Carry a dismissal across a merge that copies messages itself (#1717). */
    transferBlockedAck(
        fromSessionId: string,
        toSessionId: string,
        namespace: string,
        notifyKeyRemap?: ReadonlyMap<string, string>,
        sourceSnapshot?: { blockedAckAt: number | null; blockedAckKeys: string[] | null; blockedAckReason: string | null }
    ): void {
        this.sessionCache.transferBlockedAck(fromSessionId, toSessionId, namespace, notifyKeyRemap, sourceSnapshot)
    }

    /** Shared REST/SSE watermark allocator for attachedJob patches. */
    allocateAttachedJobVersion(sessionId: string): number {
        return this.sessionCache.allocateAttachedJobVersion(sessionId)
    }

    upsertSessionJob(
        sessionId: string,
        jobKey: string,
        body: import('@hapi/protocol').AttachedJobUpsert
    ):
        | { outcome: 'upserted'; job: import('@hapi/protocol').AttachedJob }
        | { outcome: 'session-not-found' }
        | { outcome: 'run-conflict'; job?: import('@hapi/protocol').AttachedJob } {
        const wasRunning = this.store.sessionJobs.getPrimaryRunning(sessionId)
        const result = this.store.sessionJobs.upsert(sessionId, jobKey, body)
        if (result.outcome === 'session-not-found') {
            return result
        }
        if (result.outcome === 'run-conflict') {
            return result.job
                ? { outcome: 'run-conflict', job: toAttachedJob(result.job) }
                : { outcome: 'run-conflict' }
        }
        const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
        this.sessionCache.emitAttachedJobChanged(sessionId, primary)
        this.maybeScheduleJobTerminalWake(sessionId, jobKey)
        if (wasRunning && !primary) this.retryDeferredJobWakes(sessionId)
        return {
            outcome: 'upserted',
            job: toAttachedJob(result.job)
        }
    }

    patchSessionJob(
        sessionId: string,
        jobKey: string,
        patch: import('@hapi/protocol').AttachedJobPatch
    ):
        | { outcome: 'patched'; job: import('@hapi/protocol').AttachedJob }
        | { outcome: 'not-found' }
        | { outcome: 'run-mismatch' } {
        const wasRunning = this.store.sessionJobs.getPrimaryRunning(sessionId)
        const result = this.store.sessionJobs.patch(sessionId, jobKey, patch)
        if (result.outcome !== 'patched') {
            return result
        }
        const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
        this.sessionCache.emitAttachedJobChanged(sessionId, primary)
        this.maybeScheduleJobTerminalWake(sessionId, jobKey)
        if (wasRunning && !primary) this.retryDeferredJobWakes(sessionId)
        return {
            outcome: 'patched',
            job: toAttachedJob(result.job)
        }
    }

    private jobTerminalWakeRetryKey(sessionId: string, jobKey: string): string {
        return `${sessionId}\0${jobKey}`
    }

    /**
     * Follow merge/OpenCode job-owner + key redirects before claim/release/retry
     * so a deferred wake does not abandon a transferred row.
     */
    private resolveJobWakeLocation(
        sessionId: string,
        jobKey: string,
        namespace: string
    ): { sessionId: string; jobKey: string; namespace: string } {
        const ownerId = this.resolveAttachedJobSessionId(sessionId, namespace)
        const resolvedKey = this.resolveAttachedJobKey(sessionId, ownerId, jobKey, namespace)
        return { sessionId: ownerId, jobKey: resolvedKey, namespace }
    }

    private clearJobTerminalWakeRetry(sessionId: string, jobKey: string): void {
        const key = this.jobTerminalWakeRetryKey(sessionId, jobKey)
        const timer = this.jobTerminalWakeRetryTimers.get(key)
        if (timer) {
            clearTimeout(timer)
            this.jobTerminalWakeRetryTimers.delete(key)
        }
        this.jobTerminalWakeRetryAttempts.delete(key)
    }

    /**
     * After a recoverable pre-delivery failure, drop the provisional claim and
     * retry with capped rapid backoff. Exhausted budgets leave the row eligible
     * in SQLite; {@link requeuePendingJobTerminalWakes} picks them up when a
     * runner returns (or on hub start).
     */
    private scheduleJobTerminalWakeRetry(
        sessionId: string,
        jobKey: string,
        namespace: string
    ): void {
        const key = this.jobTerminalWakeRetryKey(sessionId, jobKey)
        const attempt = (this.jobTerminalWakeRetryAttempts.get(key) ?? 0) + 1
        if (attempt > SyncEngine.JOB_WAKE_RETRY_MAX_ATTEMPTS) {
            console.warn('[session-job-wake] rapid retry budget exhausted; awaiting runner recovery', {
                sessionId,
                jobKey,
                attempt,
            })
            this.clearJobTerminalWakeRetry(sessionId, jobKey)
            return
        }
        this.jobTerminalWakeRetryAttempts.set(key, attempt)
        const existing = this.jobTerminalWakeRetryTimers.get(key)
        if (existing) clearTimeout(existing)
        const delayMs = Math.min(30_000, this.jobWakeRetryBaseMs * (2 ** (attempt - 1)))
        const timer = setTimeout(() => {
            this.jobTerminalWakeRetryTimers.delete(key)
            const loc = this.resolveJobWakeLocation(sessionId, jobKey, namespace)
            this.maybeScheduleJobTerminalWake(loc.sessionId, loc.jobKey)
        }, delayMs)
        this.jobTerminalWakeRetryTimers.set(key, timer)
    }

    /**
     * Re-claim opted-in terminal wakes that are still undelivered. Called on
     * hub start and when a machine flips offline→online. Resets rapid-retry
     * budgets so a long outage can still complete after recovery.
     */
    requeuePendingJobTerminalWakes(): void {
        if (this.jobWakeRequeueTimer) return
        this.jobWakeRequeueTimer = setTimeout(() => {
            this.jobWakeRequeueTimer = null
            this.jobTerminalWakeRetryAttempts.clear()
            let pending: import('../store/types').StoredSessionJob[] = []
            try {
                pending = this.store.sessionJobs.listPendingTerminalWakes()
            } catch (error) {
                console.warn('[session-job-wake] list pending failed', {
                    error: error instanceof Error ? error.message : String(error),
                })
                return
            }
            for (const job of pending) {
                const session = this.sessionCache.getSession(job.sessionId)
                if (!session) continue
                const loc = this.resolveJobWakeLocation(job.sessionId, job.key, session.namespace)
                this.maybeScheduleJobTerminalWake(loc.sessionId, loc.jobKey)
            }
        }, 250)
    }

    /**
     * A running job puts off the cleanup of a failed resume, and with it the
     * wakes of jobs that ended meanwhile. Those may have used up their retries
     * by the time the last job ends.
     */
    private retryDeferredJobWakes(sessionId: string): void {
        // A temporary child of a Pi resume holds up the wakes of its original session.
        const originals = this.sessionCache.getSessions()
            .filter((session) => session.metadata?.piResumeAttempt?.childSessionId === sessionId)
        for (const id of new Set([sessionId, ...originals.map((session) => session.id)])) {
            for (const job of this.store.sessionJobs.listPendingTerminalWakes(id)) {
                this.clearJobTerminalWakeRetry(id, job.key)
                this.maybeScheduleJobTerminalWake(id, job.key)
            }
        }
    }

    /**
     * After a durable job write: claim one-shot terminal wake and fire-and-forget
     * resume→send (same ordering as pingPeer). Heartbeats never reach here with
     * a new terminal claim. Claim is provisional until send persists.
     */
    private maybeScheduleJobTerminalWake(sessionId: string, jobKey: string): void {
        const session = this.sessionCache.getSession(sessionId)
        const namespace = session?.namespace
        const loc = namespace
            ? this.resolveJobWakeLocation(sessionId, jobKey, namespace)
            : { sessionId, jobKey }
        const claimed = this.store.sessionJobs.claimTerminalWake(loc.sessionId, loc.jobKey)
        if (!claimed || !isTerminalJobStatus(claimed.status)) {
            return
        }
        void this.deliverJobTerminalWake(loc.sessionId, claimed, namespace).catch((error) => {
            console.warn('[session-job-wake] deliver failed', {
                sessionId: loc.sessionId,
                jobKey: loc.jobKey,
                status: claimed.status,
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    /**
     * Resume inactive owner (if needed), wait for active, then POST a user message.
     * Injectable seams live on sessionJobWake helpers for unit tests.
     * Pre-delivery failures release the provisional claim and schedule a retry.
     */
    private async deliverJobTerminalWake(
        sessionId: string,
        job: import('../store/types').StoredSessionJob,
        namespaceHint?: string
    ): Promise<void> {
        const claimId = job.runId ?? `norun:${job.startedAt}`
        let ownerSessionId = sessionId
        let ownerJobKey = job.key
        let namespace = namespaceHint

        const releaseAndRetry = (info: Record<string, unknown>): void => {
            const ns = namespace
                ?? this.sessionCache.getSession(ownerSessionId)?.namespace
                ?? this.sessionCache.getSession(sessionId)?.namespace
            if (ns) {
                const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, ns)
                ownerSessionId = loc.sessionId
                ownerJobKey = loc.jobKey
                namespace = loc.namespace
            }
            console.warn('[session-job-wake] delivery deferred', {
                sessionId: ownerSessionId,
                jobKey: ownerJobKey,
                ...info,
            })
            this.store.sessionJobs.releaseTerminalWake(ownerSessionId, ownerJobKey, claimId)
            // Also clear a stale provisional claim left on the pre-transfer row.
            if (ownerSessionId !== sessionId || ownerJobKey !== job.key) {
                this.store.sessionJobs.releaseTerminalWake(sessionId, job.key, claimId)
            }
            if (namespace) {
                this.scheduleJobTerminalWakeRetry(ownerSessionId, ownerJobKey, namespace)
            }
        }

        try {
            const session = this.sessionCache.getSession(ownerSessionId)
            if (!session) {
                releaseAndRetry({ reason: 'session_missing' })
                return
            }
            namespace = session.namespace
            let targetId = ownerSessionId

            // A turn is running: the agent is present and can read `job list`.
            // Injecting a message here would interrupt it, so drop the wake.
            if (session.active && session.thinking) {
                this.store.sessionJobs.markTerminalWakeDelivered(ownerSessionId, ownerJobKey, claimId)
                this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
                this.clearJobTerminalWakeRetry(sessionId, job.key)
                return
            }

            if (!session.active) {
                const resume = await this.resumeSession(ownerSessionId, namespace)
                if (resume.type !== 'success') {
                    releaseAndRetry({
                        reason: 'resume_failed',
                        code: resume.code,
                        message: resume.message,
                    })
                    return
                }
                targetId = resume.sessionId
                // Resume/merge may have moved the job — follow redirects before release/send.
                const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, namespace)
                ownerSessionId = loc.sessionId
                ownerJobKey = loc.jobKey
                const becameActive = await waitUntilSessionActive({
                    getActive: () => this.sessionCache.getSession(targetId)?.active === true,
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    now: Date.now,
                    timeoutMs: 30_000,
                    pollMs: 250,
                })
                if (!becameActive) {
                    releaseAndRetry({ reason: 'not_active', sessionId: targetId })
                    return
                }
            }

            // Pi can be active before piSessionId lands (#1143) — wait briefly.
            const live = this.sessionCache.getSession(targetId)
            if (live?.metadata?.flavor === 'pi') {
                const piReady = await waitUntilSessionActive({
                    getActive: () => {
                        const s = this.sessionCache.getSession(targetId)
                        const id = s?.metadata?.piSessionId
                        return typeof id === 'string' && id.length > 0
                    },
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    now: Date.now,
                    timeoutMs: 30_000,
                    pollMs: 250,
                })
                if (!piReady) {
                    releaseAndRetry({ reason: 'pi_session_id_missing', sessionId: targetId })
                    return
                }
                // Re-check active after pi wait (mid-wait flips).
                if (this.sessionCache.getSession(targetId)?.active !== true) {
                    const resume = await this.resumeSession(targetId, namespace)
                    if (resume.type !== 'success') {
                        releaseAndRetry({
                            reason: 're_resume_failed',
                            sessionId: targetId,
                            code: resume.code,
                        })
                        return
                    }
                    targetId = resume.sessionId
                    const loc = this.resolveJobWakeLocation(ownerSessionId, ownerJobKey, namespace)
                    ownerSessionId = loc.sessionId
                    ownerJobKey = loc.jobKey
                }
            }

            // Fence to the claimed run — key reuse mid-resume must not describe run B.
            const liveJob = this.store.sessionJobs.get(ownerSessionId, ownerJobKey)
            const liveClaimId = liveJob
                ? (liveJob.runId ?? `norun:${liveJob.startedAt}`)
                : null
            if (
                !liveJob
                || liveClaimId !== claimId
                || !liveJob.wakeOnTerminal
                || !isTerminalJobStatus(liveJob.status)
            ) {
                console.warn('[session-job-wake] claimed run superseded; dropping wake', {
                    sessionId: ownerSessionId,
                    jobKey: ownerJobKey,
                    claimId,
                    liveClaimId,
                    liveStatus: liveJob?.status,
                    liveWake: liveJob?.wakeOnTerminal,
                })
                this.store.sessionJobs.releaseTerminalWake(ownerSessionId, ownerJobKey, claimId)
                this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
                this.clearJobTerminalWakeRetry(sessionId, job.key)
                return
            }

            // Prompt text from the claimed snapshot (run A), not a newer live generation.
            const text = buildJobTerminalWakePrompt({
                key: job.key,
                label: job.label,
                status: job.status,
                ...(job.detail !== undefined ? { detail: job.detail } : {}),
                ...(job.wakePrompt !== undefined ? { wakePrompt: job.wakePrompt } : {}),
                ...(job.runId !== undefined ? { runId: job.runId } : {}),
            })
            // Run-scoped localId so a rare double-send after persist dedupes.
            // Prefix must stay exempt from session-end synthetic sweep (see
            // MessageService.sweepImmediateQueuedOnSessionEnd).
            await this.sendMessage(targetId, {
                text,
                sentFrom: 'hapi-system',
                localId: buildJobWakeLocalId(ownerJobKey, claimId),
            })
            this.store.sessionJobs.markTerminalWakeDelivered(ownerSessionId, ownerJobKey, claimId)
            this.clearJobTerminalWakeRetry(ownerSessionId, ownerJobKey)
            this.clearJobTerminalWakeRetry(sessionId, job.key)
        } catch (error) {
            releaseAndRetry({
                reason: 'exception',
                error: error instanceof Error ? error.message : String(error),
            })
        }
    }

    deleteSessionJob(
        sessionId: string,
        jobKey: string,
        expectedRunId?: string
    ):
        | { outcome: 'deleted' }
        | { outcome: 'not-found' }
        | { outcome: 'run-mismatch' } {
        const wasRunning = this.store.sessionJobs.getPrimaryRunning(sessionId)
        const result = this.store.sessionJobs.delete(sessionId, jobKey, expectedRunId)
        if (result.outcome === 'deleted') {
            const primary = this.store.sessionJobs.getPrimaryRunning(sessionId)
            this.sessionCache.emitAttachedJobChanged(sessionId, primary)
            if (wasRunning && !primary) this.retryDeferredJobWakes(sessionId)
        }
        return result
    }

    private async withScratchlistUploadLock<T>(
        namespace: string,
        sessionId: string,
        fn: () => Promise<T>
    ): Promise<T> {
        const key = `${namespace}:${sessionId}`
        const previous = this.scratchlistUploadTails.get(key) ?? Promise.resolve()
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        const tail = previous.catch(() => undefined).then(() => gate)
        this.scratchlistUploadTails.set(key, tail)
        await previous.catch(() => undefined)
        try {
            return await fn()
        } finally {
            release()
            if (this.scratchlistUploadTails.get(key) === tail) {
                this.scratchlistUploadTails.delete(key)
            }
        }
    }

    async uploadScratchlistAttachment(
        sessionId: string,
        namespace: string,
        filename: string,
        contentBase64: string,
        mimeType: string
    ): Promise<{ success: true; attachment: import('@hapi/protocol').ScratchlistAttachmentMetadata } | { success: false; error: string; code?: string }> {
        const { loadScratchlistAttachmentLimitsFromEnv, isAllowedScratchlistMime } = await import('../config/scratchlistAttachmentLimits')
        const {
            estimateBase64Bytes,
            writeScratchlistAttachmentFile,
            getHapiHomeDir,
            sumScratchlistAttachmentBytesOnDisk,
        } = await import('../scratchlistAttachments/storage')
        const { validateScratchlistAttachmentsForWrite } = await import('../scratchlistAttachments/validate')

        const limits = loadScratchlistAttachmentLimitsFromEnv()
        const estimated = estimateBase64Bytes(contentBase64)
        if (estimated > limits.maxBytesPerFile) {
            return { success: false, error: 'File too large', code: 'scratchlist_attachment_too_large' }
        }
        if (!isAllowedScratchlistMime(mimeType, limits)) {
            return { success: false, error: 'Mime type not allowed', code: 'scratchlist_attachment_mime' }
        }

        const hapiHome = getHapiHomeDir()
        const buffer = Buffer.from(contentBase64, 'base64')
        return await this.withScratchlistUploadLock(namespace, sessionId, async () => {
            const sessionBytes = await sumScratchlistAttachmentBytesOnDisk(hapiHome, namespace, sessionId)
            const provisional = {
                id: 'pending',
                filename,
                mimeType,
                size: buffer.length,
                path: 'pending',
            }
            const validation = validateScratchlistAttachmentsForWrite([provisional], limits, sessionBytes)
            if (!validation.ok) {
                return { success: false, error: validation.error, code: validation.code }
            }

            const attachment = await writeScratchlistAttachmentFile(
                hapiHome,
                namespace,
                sessionId,
                filename,
                mimeType,
                buffer
            )
            return { success: true, attachment }
        })
    }

    async resolveScratchlistAttachmentsForSession(
        sessionId: string,
        namespace: string,
        claimed: import('@hapi/protocol').ScratchlistAttachmentMetadata[]
    ): Promise<
        | { ok: true; attachments: import('@hapi/protocol').ScratchlistAttachmentMetadata[] }
        | { ok: false; error: string }
    > {
        const {
            resolveScratchlistAttachmentsForSession: resolveAttachments,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return resolveAttachments(getHapiHomeDir(), namespace, sessionId, claimed)
    }

    async sumScratchlistAttachmentBytesOnDisk(sessionId: string, namespace: string): Promise<number> {
        const {
            sumScratchlistAttachmentBytesOnDisk: sumOnDisk,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return sumOnDisk(getHapiHomeDir(), namespace, sessionId)
    }

    async deleteScratchlistAttachmentById(
        sessionId: string,
        namespace: string,
        attachmentId: string
    ): Promise<boolean> {
        const {
            deleteScratchlistAttachmentById: deleteById,
            getHapiHomeDir,
        } = await import('../scratchlistAttachments/storage')
        return deleteById(getHapiHomeDir(), namespace, sessionId, attachmentId)
    }

    async readScratchlistAttachment(
        hubPath: string
    ): Promise<{ buffer: Buffer; mimeType: string; filename: string } | null> {
        const { readScratchlistAttachmentFile, getHapiHomeDir } = await import('../scratchlistAttachments/storage')
        const read = await readScratchlistAttachmentFile(getHapiHomeDir(), hubPath)
        if (!read) return null
        return { buffer: read.buffer, mimeType: 'application/octet-stream', filename: 'attachment' }
    }

    handleMachineAlive(payload: { machineId: string; time: number; health?: unknown }): void {
        const wasActive = this.machineCache.getMachine(payload.machineId)?.active === true
        this.machineCache.handleMachineAlive(payload)
        const nowActive = this.machineCache.getMachine(payload.machineId)?.active === true
        if (!wasActive && nowActive) {
            // Runner recovery: requeue wakes whose rapid-retry budget expired.
            this.requeuePendingJobTerminalWakes()
            // And receipts that were waiting for a session on it.
            this.receiptService?.retryPending()
        }
    }

    /**
     * Manual stop-runner for supervised hosts only (banner Restart).
     * Detached `hapi runner start` has no supervisor — stop would leave the
     * host offline. Require `metadata.supervisedRestart` (HAPI_RUNNER_SUPERVISED=1).
     */
    async restartMachineRunner(machineId: string, namespace: string): Promise<
        | { type: 'success'; message: string }
        | { type: 'error'; message: string; code: 'machine_not_found' | 'machine_offline' | 'restart_unsupported' | 'restart_failed' }
    > {
        const machine = this.machineCache.getMachineByNamespace(machineId, namespace)
            ?? this.machineCache.refreshMachine(machineId)
        if (!machine || machine.namespace !== namespace) {
            return { type: 'error', message: 'Machine not found', code: 'machine_not_found' }
        }
        if (!machine.active) {
            return { type: 'error', message: 'Machine is offline', code: 'machine_offline' }
        }
        if (machine.metadata?.supervisedRestart !== true) {
            return {
                type: 'error',
                message: 'Restart requires a supervised runner (HAPI_RUNNER_SUPERVISED=1); unsupervised stop would leave the host offline',
                code: 'restart_unsupported',
            }
        }
        try {
            await this.rpcGateway.stopRunner(machineId)
            return { type: 'success', message: 'Runner stop requested; supervisor will relaunch' }
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : 'Failed to restart runner',
                code: 'restart_failed',
            }
        }
    }

    private expireInactive(): void {
        const expired = this.sessionCache.expireInactive()
        // A session that just went away may be one somebody waits on; the
        // expiry does not pass through handleRealtimeEvent, so say it here.
        for (const id of expired) {
            this.receiptService?.onExpired(id)
        }
        // Sort by most recent first so dedup keeps the newest session when multiple
        // duplicates for the same agent thread expire in the same sweep.
        const sorted = expired
            .map((id) => this.sessionCache.getSession(id))
            .filter((s): s is NonNullable<typeof s> => s != null)
            .sort((a, b) => (b.activeAt - a.activeAt) || (b.updatedAt - a.updatedAt))
        for (const session of sorted) {
            this.markSteerDispatchesUncertain(session)
            this.triggerDedupIfNeeded(session.id)
        }
        this.machineCache.expireInactive?.()
        // tiann/hapi#1820: `activeAt` expiry above only catches sessions whose
        // socket went quiet. Keepalive-only zombies keep `activeAt` fresh
        // forever, so reconcile their agent-health signal separately.
        this.sessionCache.reconcileKeepaliveIdle()
        // Piggybacked on the inactivity tick; not a logical part of expireInactive
        // but shares its 5s cadence (avoids a second timer).
        const held = new Set(this.historyActionsInFlight)
        for (const session of this.sessionCache.getSessions()) if (this.openCodeRewindPending(session.id)) held.add(session.id)
        this.messageService.releaseMatureScheduledMessages(Date.now(), held)
        void this.reconcileOpenCodeClears()
        this.reconcileDerivedToolWork()
    }

    /**
     * Work-scoped liveness sweep, piggybacked on the 5s inactivity tick.
     *
     * `thinking` is turn-scoped: the CLI flips it false at the SDK result
     * even while autonomous rounds (background tasks, scheduled follow-ups)
     * keep streaming tool calls. For connected sessions that claim neither
     * thinking nor background tasks nor an attached job, derive "open tool
     * work" straight from the transcript tail and broadcast it as
     * `derivedToolWork`, so the session row shows work instead of a stale
     * "waiting". Sessions inside the queued-prompt thinking grace are left
     * alone — their spinner is already accounted for. When a session stops
     * being eligible while the flag is still set, clear it so the derived
     * signal never outlives the state it vouched for.
     */
    private reconcileDerivedToolWork(): void {
        const now = Date.now()
        const candidates: Session[] = []
        for (const session of this.sessionCache.getSessions()) {
            if (this.isDerivedToolWorkCandidate(session)) {
                candidates.push(session)
            } else if (session.derivedToolWork === true) {
                this.sessionCache.noteDerivedWork(session.id, false)
            }
        }
        if (candidates.length === 0) return
        // One batched primary-job read: a session with a running attached
        // job already renders work; the sweep must not double-report.
        const primaryJobs = this.getPrimaryAttachedJobsBySessionIds(candidates.map((session) => session.id))
        for (const session of candidates) {
            if ((primaryJobs.get(session.id) ?? null) !== null) continue
            this.sessionCache.noteDerivedWork(session.id, this.store.messages.getLiveToolWork(session.id))
        }
    }

    /** Eligibility for the derived-work sweep: connected, no thinking flag,
     *  and no declared background tasks. */
    private isDerivedToolWorkCandidate(session: Session): boolean {
        if (!session.active || session.thinking) return false
        if ((session.backgroundTaskCount ?? 0) > 0) return false
        return true
    }

    private async reconcileOpenCodeClears(): Promise<void> {
        for (let session of this.sessionCache.getSessions()) {
            const operation = session.metadata?.opencodeClearOperation
            if (session.active || !operation) continue
            if (operation.state === 'reserved') continue
            if (operation.state === 'abort-needed') {
                this.abortOpenCodeClearSession(session.id, session.namespace, operation.replacementSessionId, 'abort-needed')
                continue
            }
            if (!['cleanup-confirmed', 'finalizing', 'pending', 'failed'].includes(operation.state)) continue
            // A confirmed missing-workspace rejection is not a transient
            // failure - retrying every 5s against an unchanged directory
            // just rewrites operation state and resends a spawn guaranteed
            // to fail again. Wait for an explicit manual retry (which clears
            // this flag) instead.
            if (operation.state === 'failed' && operation.workspaceMissing) continue
            if (session.metadata?.lifecycleState !== 'archived' || session.metadata.archiveReason !== 'Cleared by /clear') {
                const result = this.store.sessions.updateSessionMetadata(session.id, {
                    ...session.metadata,
                    lifecycleState: 'archived',
                    lifecycleStateSince: Date.now(),
                    archiveReason: 'Cleared by /clear'
                }, session.metadataVersion, session.namespace, { touchUpdatedAt: false })
                if (result.result !== 'success') continue
                session = this.sessionCache.refreshSession(session.id) ?? session
            }
            await this.clearOpenCodeSession(session.id, session.namespace).catch(() => {})
        }
    }

    private reloadAll(): void {
        this.sessionCache.reloadAll()
        this.machineCache.reloadAll()
        this.reconcilePendingClaudeRewinds()
        this.queuePersistedActiveCursorAutoBridgeReconcile()
    }

    /**
     * Hub restart: in-memory pendingAutoBridgeReconcile is empty. If SQLite
     * restored a Cursor row as already active, the first heartbeat is not an
     * inactive→active transition — seed those ids so handleSessionAlive still
     * pushes persisted settings.json.
     */
    private queuePersistedActiveCursorAutoBridgeReconcile(): void {
        for (const session of this.sessionCache.getSessions()) {
            if (
                session.active
                && session.namespace === 'default'
                && session.metadata?.flavor === 'cursor'
            ) {
                this.pendingAutoBridgeReconcile.add(session.id)
            }
        }
    }

    getOrCreateSession(
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string,
        requestedId?: string
    ): Session {
        return this.sessionCache.getOrCreateSession(
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort,
            requestedId
        )
    }

    adoptPreallocatedSession(
        id: string,
        tag: string,
        metadata: unknown,
        agentState: unknown,
        namespace: string,
        model?: string,
        effort?: string,
        modelReasoningEffort?: string
    ): Session {
        return this.sessionCache.adoptPreallocatedSession(
            id,
            tag,
            metadata,
            agentState,
            namespace,
            model,
            effort,
            modelReasoningEffort
        )
    }

    getOrCreateMachine(id: string, metadata: unknown, runnerState: unknown, namespace: string): Machine {
        return this.machineCache.getOrCreateMachine(id, metadata, runnerState, namespace)
    }

    async sendMessage(
        sessionId: string,
        payload: {
            text: string
            localId?: string | null
            attachments?: Array<{
                id: string
                filename: string
                mimeType: string
                size: number
                path: string
                previewUrl?: string
            }>
            sentFrom?: 'telegram-bot' | 'webapp' | 'hapi-system'
            scheduledAt?: number | null
            deliveryMode?: MessageDeliveryMode | 'default'
        }
    ): Promise<void> {
        if (this.historyActionsInFlight.has(sessionId) || this.openCodeRewindPending(sessionId)) {
            throw new Error('Conversation history action already in progress')
        }
        if (!this.sessionCache.getSession(sessionId)?.thinking) {
            this.automaticTitleSuggestionService.onTurnStarted(sessionId)
        }
        const steer = await this.followUpSteers(sessionId, payload)
        const { actualSessionId, createdAt: activeTurnStartedAt, inserted } = await this.messageService.sendMessage(sessionId, {
            ...payload,
            deliveryMode: steer || payload.deliveryMode === 'default' ? 'queue' : payload.deliveryMode
        })
        // A replayed localId reuses its row, which an earlier steer may already have delivered.
        if (steer && inserted) this.steerFollowUp(actualSessionId, payload.localId!)
        const current = this.store.sessions.getSession(actualSessionId)
        const metadata = current?.metadata as Record<string, unknown> | null | undefined
        if (current && typeof metadata?.codexImportedAt === 'number') {
            this.store.sessions.updateSessionMetadata(actualSessionId,
                { ...metadata, codexImportedAt: null }, current.metadataVersion, current.namespace,
                { touchUpdatedAt: false })
            this.sessionCache.refreshSession(actualSessionId)
        }
        // A future-scheduled message is deliberately withheld from the CLI by
        // `MessageService.sendMessage`, so the agent has not been given the
        // reply yet. Marking it queued would start a thinking turn that nothing
        // ends, and (#1717) clear the blocked footer for a blocker the operator
        // has not actually answered — cancelling the schedule would leave it
        // erased. Its turn starts when the CLI confirms delivery
        // (`noteTurnPromptDelivered`).
        const futureScheduled = typeof payload.scheduledAt === 'number'
            && payload.scheduledAt > Date.now()
        if (!futureScheduled) {
            this.sessionCache.markMessageQueued(actualSessionId, Date.now(), activeTurnStartedAt)
        }
        this.sessionCache.recordSessionActivity(actualSessionId, Date.now())
    }

    /**
     * Whether this send should be offered to the running turn. Steering is the
     * queued row's existing Steer action, so the message is always queued first
     * and simply stays queued when the turn cannot take it.
     */
    private async followUpSteers(
        sessionId: string,
        payload: { text: string; localId?: string | null; attachments?: unknown[]; scheduledAt?: number | null; deliveryMode?: MessageDeliveryMode | 'default' }
    ): Promise<boolean> {
        const session = this.sessionCache.getSession(sessionId)
        // Pi keeps its direct steer for an explicit request (attachments included).
        if (payload.deliveryMode === 'steer' && session?.metadata?.flavor === 'pi') return false
        if (!payload.localId || payload.scheduledAt != null || payload.attachments?.length) return false
        // Slash commands run between turns.
        if (payload.text.trimStart().startsWith('/')) return false
        if (!this.canSteerFollowUp(sessionId)) return false
        if (payload.deliveryMode !== 'default') return payload.deliveryMode === 'steer'
        const dataDir = this.resolveSettingsDataDir()
        if (!dataDir) return false
        // Unreadable settings queue too.
        const settings = await readSettingsOrThrowCached(getSettingsFile(dataDir)).catch(() => null)
        return settings !== null && settings.followUpDefault !== 'queue'
    }

    /**
     * A turn that can take a steer now, with no approval or question waiting (a Claude steer would deny it).
     * An older Claude runner denies a decision that opens after this check, so it only gets the queue.
     */
    private canSteerFollowUp(sessionId: string): boolean {
        const session = this.sessionCache.getSession(sessionId)
        if (session?.metadata?.flavor === 'claude' && session.metadata.capabilities?.automaticSteer !== true) return false
        return Boolean(session?.active && session.thinking && hasActiveSteeringTurn(session))
            && Object.keys(session?.agentState?.requests ?? {}).length === 0
    }

    /** One steer at a time per session, and never past an older message that is still waiting. */
    private steerFollowUp(sessionId: string, localId: string): void {
        const attempt = async (): Promise<boolean> => {
            const now = Date.now()
            // Agent rows with a localId (OpenCode compaction events) are never acknowledged; only prompts wait.
            const oldest = this.store.messages.getUninvokedLocalMessages(sessionId, { deliverableOnly: true })
                .find((message) => unwrapRoleWrappedRecordEnvelope(message.content)?.role === 'user'
                    && (message.scheduledAt == null || message.scheduledAt <= now))
            // The turn may have ended, or asked for a decision, since the message was accepted.
            if ((oldest && oldest.localId !== localId) || !this.canSteerFollowUp(sessionId)) return true
            if (this.store.messages.lookupQueuedMessage(sessionId, localId).status !== 'queued') return true
            return (await this.steerQueuedMessage(sessionId, localId, { automatic: true })).status !== 'failed'
        }
        const run = (this.followUpSteerChains.get(sessionId) ?? Promise.resolve()).then(async () => {
            if (await attempt()) return
            // A runner may still be admitting the message to its own queue; try once more.
            await new Promise((resolve) => setTimeout(resolve, 1_000))
            await attempt()
        }).catch(() => undefined).finally(() => {
            if (this.followUpSteerChains.get(sessionId) === run) this.followUpSteerChains.delete(sessionId)
        })
        this.followUpSteerChains.set(sessionId, run)
    }

    async cancelQueuedMessage(
        sessionId: string,
        messageId: string
    ): Promise<CancelQueuedMessageResult> {
        return this.messageService.cancelQueuedMessage(sessionId, messageId)
    }

    async retryIndeterminateMessage(
        sessionId: string,
        messageId: string
    ): Promise<RetryIndeterminateMessageResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const session = this.sessionCache.getSession(sessionId)
        if (session?.metadata?.flavor === 'opencode' && !session.active) {
            const row = this.store.messages.lookupQueuedMessage(sessionId, messageId)
            if (row.status === 'indeterminate' && row.localId) {
                const resume = await this.resumeSession(sessionId, session.namespace)
                // Retry needs a CLI cancellation ACK, so wait for room membership after spawn.
                if (resume.type !== 'success' || !await waitUntilSessionActive({
                    getActive: () => this.io.of('/cli').adapter.rooms.has(`session:${resume.sessionId}`),
                    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
                    now: Date.now,
                    timeoutMs: 30_000,
                    pollMs: 250
                })) return { status: 'retry-unavailable', localId: row.localId }
                sessionId = resume.sessionId
                if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
            }
        }
        return this.messageService.retryIndeterminateMessage(sessionId, messageId)
    }

    /**
     * Ask the CLI to deliver one waiting-queue message into the active turn
     * (native steer). Supported for Claude, Pi, Codex, OpenCode, Antigravity,
     * and Cursor ACP sessions; the CLI's handler is registered per flavor. Legacy
     * stream-json Cursor sessions and other flavors are rejected by the
     * capability gate.
     */
    async steerQueuedMessage(
        sessionId: string,
        messageId: string,
        options?: { automatic?: boolean }
    ): Promise<SteerQueuedMessageResponse> {
        if (this.openCodeRewindPending(sessionId)) return { status: 'failed', error: 'OpenCode rewind requires reconciliation', localId: null }
        const session = this.getSession(sessionId)
        if (!session) {
            return { status: 'failed', error: 'Session not found', localId: null }
        }
        if (!isSteeringSupportedForSession(session.metadata)) {
            // An agy session gets its ACP marker only once its CLI has picked
            // the transport, a few seconds after spawn.
            const error = session.metadata?.flavor === 'agy'
                ? 'Antigravity is not running on agy acp (yet); Steer is not available'
                : 'Steering is only supported for Claude, Pi, Codex, OpenCode, Antigravity, and Cursor ACP sessions'
            return { status: 'failed', error, localId: null }
        }
        if (session.agentState?.controlledByUser === true && !session.metadata?.capabilities?.concurrentClients) {
            return { status: 'failed', error: 'Steering is only available for remote sessions', localId: null }
        }

        const invokedResponse = (message: DecryptedMessage): SteerQueuedMessageResponse => ({
            status: 'invoked',
            message: {
                id: message.id,
                seq: message.seq,
                localId: message.localId,
                content: message.content,
                createdAt: message.createdAt,
                invokedAt: message.invokedAt,
                scheduledAt: message.scheduledAt
            }
        })
        const lookup = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (lookup.status === 'absent') {
            return { status: 'failed', error: 'Message not found', localId: null }
        }
        if (lookup.status === 'invoked') {
            return invokedResponse(lookup.message)
        }
        const { localId, scheduledAt } = lookup
        if (!localId) {
            return { status: 'failed', error: 'Message has no localId', localId: null }
        }
        // Reject every scheduled row — mature ones included. A matured row is
        // released by the scheduled-FIFO path moments later anyway, and the web
        // never offers Steer on scheduled rows.
        if (scheduledAt != null) {
            return { status: 'failed', error: 'Scheduled messages cannot be steered', localId }
        }

        let failure: string
        try {
            const result = await this.rpcGateway.steerQueuedMessage(sessionId, localId, options)
            const settled = this.store.messages.lookupQueuedMessage(sessionId, messageId)
            if (settled.status === 'invoked') return { status: 'invoked', message: settled.message }
            if (result.steered) {
                // The CLI answered after writing the steer request: the earliest
                // hub-observable send moment. agy never echoes steers, so its
                // confirmation only arrives at turn end; remembering the send
                // moment stamps `invoked_at` above the reply it caused.
                if (session.metadata?.flavor === 'agy') {
                    rememberSteerSentAt(sessionId, localId)
                }
                return { status: 'steered', localId }
            }
            failure = result.error ?? 'Steer failed'
        } catch (error) {
            failure = error instanceof Error ? error.message : 'Steer failed'
        }
        // The consumed event can win the race against an RPC error or stale
        // negative reply. Persisted invocation is authoritative in either case.
        const current = this.store.messages.lookupQueuedMessage(sessionId, messageId)
        if (current.status === 'invoked') return invokedResponse(current.message)
        return { status: 'failed', error: failure, localId }
    }

    sweepImmediateQueuedOnSessionEnd(sessionId: string, invokedAt: number, holdUndelivered?: boolean): void {
        // Restore prompts routed to the replacement before holding the source queue.
        if (holdUndelivered) this.abortReservedClear(this.sessionCache.getSession(sessionId))
        this.messageService.sweepImmediateQueuedOnSessionEnd(sessionId, invokedAt, holdUndelivered)
    }

    async approvePermission(
        sessionId: string,
        requestId: string,
        mode?: PermissionMode,
        allowTools?: string[],
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        answers?: Record<string, string[]> | Record<string, { answers: string[] }>,
        instanceId?: string
    ): Promise<PermissionDecisionResponse['acknowledgement']> {
        // Do not clear agentState.requests here on PermissionRequestNotFoundError.
        // A concurrent first answer may still be finalizing asynchronously; hub-side
        // cancel would race it into "canceled" and drop the real decision
        // (tiann/hapi#2415 review). CLI orphan finalize owns sticky-badge cleanup.
        return this.rpcGateway.approvePermission(sessionId, requestId, mode, allowTools, decision, answers, instanceId)
    }

    async denyPermission(
        sessionId: string,
        requestId: string,
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
        instanceId?: string
    ): Promise<PermissionDecisionResponse['acknowledgement']> {
        return this.rpcGateway.denyPermission(sessionId, requestId, decision, instanceId)
    }

    async abortSession(sessionId: string): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        await this.rpcGateway.abortSession(sessionId)
    }

    private assertConversationHistoryIdle(session: Session, allowRunningHistoricalFork = false, requireActive = true): void {
        if (this.openCodeRewindPending(session.id)) throw new Error('OpenCode rewind requires reconciliation')
        if (requireActive && !session.active) {
            throw new Error('Session must be active')
        }
        if (session.active && session.agentState?.controlledByUser === true && !session.metadata?.capabilities?.concurrentClients) {
            throw new Error('Conversation history actions require a remote session')
        }
        if (session.thinking && !allowRunningHistoricalFork) {
            throw new Error('Session is busy')
        }
        if (session.metadata?.conversationHistoryDiverged === true) {
            throw new Error('Conversation history is diverged; refuse further fork/rewind')
        }
        const queued = this.store.messages.getUninvokedLocalMessages(session.id)
        if (queued.length > 0) {
            throw new Error('Session has queued messages')
        }
        // A pending Claude rewind means the hub transcript and the native
        // boundary are mid-handoff: the hub truncated at RPC success and the
        // CLI is re-arming the native boundary. Forking or rewinding here
        // would copy rows the native side already dropped (the #1673 class of
        // drift), so history actions wait for the next prompt to settle it.
        if (session.metadata?.claudeRewind) {
            throw new Error('A Claude rewind is pending; send a message to settle it first')
        }
    }

    /** Stale localIds must fail before native fork/rewind mutates agent history. */
    private assertInvokedHistoryBoundary(sessionId: string, messageLocalId: string): void {
        const boundary = this.store.messages.getAllMessages(sessionId).find(
            (message) => message.localId === messageLocalId && message.invokedAt != null
        )
        if (!boundary) {
            throw new Error('History boundary message not found or not yet invoked')
        }
    }

    /**
     * A `--fork-session` fork (Claude) materializes only after the child
     * process starts. Poll until the child metadata has a native id distinct
     * from the source.
     */
    private async waitForDistinctNativeForkBound(
        childId: string,
        sourceNativeSessionId: string,
        metadataKey: NativeSessionIdField,
        timeoutMs: number = 60_000
    ): Promise<boolean> {
        const startedAt = Date.now()
        while (Date.now() - startedAt < timeoutMs) {
            this.sessionCache.refreshSession(childId)
            const child = this.sessionCache.getSession(childId)
            const boundId = child?.metadata?.[metadataKey]
            if (
                typeof boundId === 'string'
                && boundId.length > 0
                && boundId !== sourceNativeSessionId
            ) {
                return true
            }
            // Give the runner a few seconds to come up before treating inactivity as failure.
            if (child && !child.active && Date.now() - startedAt > 5_000) {
                return false
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    private restoreForkSummaryMetadata(
        childId: string,
        namespace: string,
        summary: NonNullable<Session['metadata']>['summary']
    ): void {
        if (!summary) return
        for (let retry = 0; retry < 5; retry++) {
            const current = this.sessionCache.refreshSession(childId)
            if (!current?.metadata) return
            if (current.metadata.name?.trim()) return
            const updated = this.store.sessions.updateSessionMetadata(
                childId,
                { ...current.metadata, summary },
                current.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (updated.result === 'success') { this.sessionCache.refreshSession(childId); return }
            if (updated.result === 'error') return
        }
    }

    /**
     * A native fork may be created before its runner child has loaded it. Wait
     * for the exact persisted native id; Pi additionally requires its
     * validated `session-ready` event before the fork is visible to callers.
     */
    private async waitForExactNativeForkBound(
        childId: string,
        expectedNativeSessionId: string,
        metadataKey: NativeSessionIdField,
        requireSessionReady: boolean,
        timeoutMs: number = 60_000
    ): Promise<boolean> {
        const startedAt = Date.now()
        while (Date.now() - startedAt < timeoutMs) {
            this.sessionCache.refreshSession(childId)
            const child = this.sessionCache.getSession(childId)
            const boundId = child?.metadata?.[metadataKey]
            if (typeof boundId === 'string' && boundId.length > 0) {
                if (boundId !== expectedNativeSessionId) return false
                if (!requireSessionReady || this.sessionReadyIds.has(childId)) return true
            }
            if (child && !child.active && Date.now() - startedAt > 5_000) {
                return false
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    /** Drop history locators that no longer have a corresponding message row. */
    private scrubHistoryLocators(sessionId: string, namespace: string): void {
        const remainingLocalIds = new Set(
            this.store.messages.getAllMessages(sessionId)
                .flatMap((message) => (message.localId ? [message.localId] : []))
        )
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return

            const nextMetadata: Record<string, unknown> = { ...session.metadata }
            let changed = false

            const points = session.metadata.conversationHistoryPoints
            if (points) {
                const nextPoints = Object.fromEntries(
                    Object.entries(points).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextPoints).length !== Object.keys(points).length) {
                    changed = true
                    if (Object.keys(nextPoints).length > 0) {
                        nextMetadata.conversationHistoryPoints = nextPoints
                    } else {
                        delete nextMetadata.conversationHistoryPoints
                    }
                }
            }

            const indexes = session.metadata.conversationHistoryIndexes
            if (indexes) {
                const nextIndexes = Object.fromEntries(
                    Object.entries(indexes).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextIndexes).length !== Object.keys(indexes).length) {
                    changed = true
                    if (Object.keys(nextIndexes).length > 0) {
                        nextMetadata.conversationHistoryIndexes = nextIndexes
                    } else {
                        delete nextMetadata.conversationHistoryIndexes
                    }
                }
            }

            const turns = session.metadata.conversationHistoryTurns
            if (turns) {
                const nextTurns = Object.fromEntries(
                    Object.entries(turns).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextTurns).length !== Object.keys(turns).length) {
                    changed = true
                    if (Object.keys(nextTurns).length > 0) {
                        nextMetadata.conversationHistoryTurns = nextTurns
                    } else {
                        delete nextMetadata.conversationHistoryTurns
                    }
                }
            }

            const entryIds = session.metadata.conversationHistoryEntryIds
            if (entryIds) {
                const nextEntryIds = Object.fromEntries(
                    Object.entries(entryIds).filter(([localId]) => remainingLocalIds.has(localId))
                )
                if (Object.keys(nextEntryIds).length !== Object.keys(entryIds).length) {
                    changed = true
                    if (Object.keys(nextEntryIds).length > 0) {
                        nextMetadata.conversationHistoryEntryIds = nextEntryIds
                    } else {
                        delete nextMetadata.conversationHistoryEntryIds
                    }
                }
            }

            if (!changed) return

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
            this.sessionCache.refreshSession(sessionId)
        }
    }

    private completeOpencodeForkValidation(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata || session.namespace !== namespace) throw new Error('OpenCode fork child disappeared')
            if (!session.metadata.opencodeForkPending) return
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...session.metadata, opencodeForkPending: undefined }, session.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') break
        }
        throw new Error('OpenCode fork child validation could not be committed')
    }

    private markConversationHistoryDiverged(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            if (session.metadata.conversationHistoryDiverged === true) return

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...session.metadata, conversationHistoryDiverged: true },
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
            this.sessionCache.refreshSession(sessionId)
        }
    }

    private archivedForkPending(sessionId: string, namespace?: string): boolean {
        const session = namespace ? this.sessionCache.getSessionByNamespace(sessionId, namespace) : this.sessionCache.getSession(sessionId)
        if (!session) return false
        if (session.metadata?.codexArchivedFork) return true
        const parent = session.metadata?.forkedFrom
            ? this.sessionCache.getSessionByNamespace(session.metadata.forkedFrom, session.namespace) : undefined
        return parent?.metadata?.codexArchivedFork?.childSessionId === sessionId
    }

    /**
     * Finds the session (itself or its fork parent) holding a confirmed-
     * rejected `codexArchivedFork` reservation that is blocking `sessionId`'s
     * deletion - distinct from an uncertain outcome, which must stay
     * protected. If the workspace restoration the reservation is waiting on
     * is never going to happen, the user needs a way to discard it rather
     * than retry an unrecoverable rejection forever.
     */
    private archivedForkConfirmedRejectedOwner(sessionId: string): string | undefined {
        const session = this.sessionCache.getSession(sessionId)
        if (!session) return undefined
        if (session.metadata?.codexArchivedFork?.confirmedRejected) return sessionId
        const parent = session.metadata?.forkedFrom
            ? this.sessionCache.getSessionByNamespace(session.metadata.forkedFrom, session.namespace) : undefined
        if (parent?.metadata?.codexArchivedFork?.childSessionId === sessionId
            && parent.metadata.codexArchivedFork.confirmedRejected) {
            return parent.id
        }
        return undefined
    }

    private isPtySession(sessionId: string, namespace: string): boolean {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
        return (session?.agentState as { startingMode?: string } | null)?.startingMode === 'pty'
    }

    private writeCodexResumePending(sessionId: string, namespace: string,
        pending: NonNullable<Session['metadata']>['codexResumePending']): void {
        for (let retry = 0; retry < 5; retry++) {
            const current = this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata || current.namespace !== namespace) throw new Error('Codex resume source changed')
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...current.metadata, codexResumePending: pending ?? null }, current.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') { this.sessionCache.refreshSession(sessionId); return }
            if (result.result === 'error') break
        }
        throw new Error('Failed to persist Codex resume state')
    }

    private reconcileCodexResume(session: Session): boolean {
        const pending = session.metadata?.codexResumePending
        if (!pending) return true
        if (session.active && this.sessionReadyIds.has(session.id) && session.metadata?.codexSessionId === pending.nativeSessionId) {
            this.writeCodexResumePending(session.id, session.namespace, undefined)
            return true
        }
        // A missing acknowledgement is not evidence of a stray child. The
        // runner may still own the original healthy session under this same
        // id, and its stop-session RPC archives the native thread. Only a
        // matching ready signal or an explicit archive may clear this fence.
        return false
    }

    private setArchivedForkAttempt(sessionId: string, namespace: string,
        attempt: NonNullable<Session['metadata']>['codexArchivedFork'], allowActiveClear = false): Session {
        for (let retry = 0; retry < 5; retry++) {
            const source = this.sessionCache.refreshSession(sessionId)
            if (!source || source.namespace !== namespace || (source.active && !(allowActiveClear && !attempt)) || !source.metadata) throw new Error('Archived source changed during fork')
            const result = this.store.sessions.updateSessionMetadata(sessionId,
                { ...source.metadata, codexArchivedFork: attempt ?? null }, source.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') return this.sessionCache.refreshSession(sessionId)!
            if (result.result === 'error') break
        }
        throw new Error('Failed to persist archived fork reservation')
    }

    private async forkArchivedCodexSession(source: Session, namespace: string, messageLocalId?: string): Promise<
        { type: 'success'; sessionId: string } | { type: 'error'; message: string }
    > {
        try {
            const metadata = source.metadata!
            const { machineId, codexSessionId, path } = this.assertArchivedForkEligible(source, namespace, messageLocalId)
            let attempt = metadata.codexArchivedFork
            if (attempt && attempt.boundaryLocalId !== messageLocalId) throw new Error('A previous archived fork is pending at another boundary; retry that fork first')
            const turnId = attempt ? attempt.boundaryTurnId : messageLocalId ? metadata.conversationHistoryTurns?.[messageLocalId] : undefined
            if (messageLocalId) {
                if (!attempt) this.assertInvokedHistoryBoundary(source.id, messageLocalId)
                if (!turnId) throw new Error('No native history point for this message')
            }
            if (!attempt) {
                attempt = { operationId: randomUUID(), childSessionId: randomUUID(),
                    ...(messageLocalId ? { boundaryLocalId: messageLocalId, boundaryTurnId: turnId! } : {}) }
                this.setArchivedForkAttempt(source.id, namespace, attempt)
            }
            const childId = attempt.childSessionId
            let child = this.sessionCache.refreshSession(childId)
            if (child?.active) {
                if (!attempt.nativeSessionId || child.metadata?.codexSessionId !== attempt.nativeSessionId
                    || child.namespace !== namespace || child.metadata?.forkedFrom !== source.id) throw new Error('Archived fork child binding is unconfirmed')
                if (!await this.waitForExactNativeForkBound(childId, attempt.nativeSessionId, 'codexSessionId', true, 90_000)
                    || !this.sessionCache.getSession(childId)?.active) throw new Error('Archived fork child native startup is not confirmed')
                this.setArchivedForkAttempt(source.id, namespace, undefined)
                return { type: 'success', sessionId: childId }
            }
            if (!child) {
                child = this.sessionCache.getOrCreateSession(`archived-fork:${attempt.operationId}`, {
                    path: path, host: metadata.host, machineId: machineId, flavor: 'codex',
                    forkedFrom: source.id, startedBy: 'runner',
                    summary: buildForkSessionSummary(metadata)
                }, null, namespace, source.model ?? undefined, source.effort ?? undefined, source.modelReasoningEffort ?? undefined, childId)
            } else if (child.namespace !== namespace || child.metadata?.forkedFrom !== source.id) throw new Error('Invalid archived fork reservation')
            if (attempt.spawnAttempted) {
                const stopped = await this.rpcGateway.stopRunnerSession(machineId, childId)
                const confirmed = stopped === 'stopped' || stopped === 'already_gone'
                if (!confirmed) throw new Error('Previous fork launcher outcome is unconfirmed; retry after cleanup')
            }
            if (!attempt.nativeSessionId) {
                const result = await this.rpcGateway.forkArchivedCodex(machineId, {
                    operationId: attempt.operationId, sourceSessionId: source.id,
                    sourceThreadId: codexSessionId, directory: path,
                    ...(messageLocalId ? { boundary: { localId: messageLocalId, turnId: turnId! } } : {})
                })
                if ('error' in result) {
                    if (result.rollbackSafe) {
                        this.setArchivedForkAttempt(source.id, namespace, undefined, true)
                        await this.sessionCache.deleteSession(childId)
                    }
                    throw new Error(result.error)
                }
                if (result.nativeSessionId === codexSessionId) throw new Error('Native fork reused the source identity')
                attempt = { ...attempt, nativeSessionId: result.nativeSessionId }
                this.setArchivedForkAttempt(source.id, namespace, attempt)
            }
            child = this.sessionCache.refreshSession(childId)!
            const updated = this.store.sessions.updateSessionMetadata(childId,
                { ...child.metadata!, codexSessionId: attempt.nativeSessionId }, child.metadataVersion, namespace, { touchUpdatedAt: false })
            if (updated.result !== 'success') throw new Error('Failed to bind native fork to its child')
            this.sessionCache.refreshSession(childId)
            // A fresh attempt supersedes any earlier confirmed rejection -
            // this one's outcome is uncertain again until proven otherwise.
            attempt = { ...attempt, spawnAttempted: true, confirmedRejected: undefined }
            this.setArchivedForkAttempt(source.id, namespace, attempt)
            const spawn = await this.rpcGateway.spawnSession(machineId, path, 'codex',
                source.model ?? undefined, source.modelReasoningEffort ?? undefined, undefined, 'simple', undefined,
                attempt.nativeSessionId, source.effort ?? undefined, source.permissionMode, source.serviceTier ?? undefined,
                childId, source.collaborationMode)
            if (spawn.type === 'success' && spawn.sessionId !== childId) throw new Error('Fork launcher returned a different session')
            if (spawn.type === 'error' && spawn.childStarted === false) {
                // A confirmed pre-exec rejection never started a process, so
                // the next retry must not need a stop confirmation at all -
                // persist spawnAttempted:false while keeping the reserved
                // child and native thread IDs, rather than requiring an
                // uncertain 'unknown' StopSession reply to stand in for one.
                // confirmedRejected lets assertSessionDeletable allow the
                // user to discard the reservation instead of retrying an
                // unrecoverable rejection forever.
                this.setArchivedForkAttempt(source.id, namespace, { ...attempt, spawnAttempted: false, confirmedRejected: true })
                // No trailing period: the catch block below appends its own
                // sentence ("The source was not reopened...") after whatever
                // is thrown here.
                throw new Error(spawn.workspaceMissing ? `${spawn.message} Restore the workspace, then retry the same fork` : spawn.message)
            }
            // A slow Runner can confirm its already-created child after the
            // spawn RPC deadline. Observe the reserved binding; never spawn a
            // second engine just because that acknowledgement was delayed.
            const deadline = Date.now() + 90_000
            let bound = false
            do {
                const ready = this.sessionCache.refreshSession(childId)
                if (!ready || ready.metadata?.codexSessionId !== attempt.nativeSessionId) throw new Error('Fork child native binding changed')
                bound = ready.active && this.sessionReadyIds.has(childId)
                if (!bound) await new Promise(resolve => setTimeout(resolve, 250))
            } while (!bound && Date.now() < deadline)
            if (!bound) throw new Error(spawn.type === 'error' ? spawn.message : 'Archived fork child did not become ready')
            this.setArchivedForkAttempt(source.id, namespace, undefined)
            return { type: 'success', sessionId: childId }
        } catch (error) {
            return { type: 'error', message: `${error instanceof Error ? error.message : String(error)}. The source was not reopened; retry the same fork to reconcile a pending operation.` }
        }
    }

    async branchConversation(
        sessionId: string,
        namespace: string,
        request: BranchConversationRequest
    ): Promise<({ type: 'success' } & BranchConversationResponse) | { type: 'error'; message: string }> {
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            const access = this.resolveSessionAccess(sessionId, namespace)
            if (!access.ok) throw new Error('Session not found or access denied')
            const source = access.session
            const childId = branchSessionId(namespace, sessionId, request.requestId)
            const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex')
            const existing = this.getSessionByNamespace(childId, namespace)
            if (existing) {
                if (existing.metadata?.conversationBranch?.requestFingerprint !== fingerprint) {
                    throw new Error('Branch request id was already used with different options')
                }
                return { type: 'success', sessionId: childId,
                    ...(existing.metadata.conversationBranch.state !== 'started'
                        ? { warning: 'Launch outcome is uncertain. Inspect this child before starting another branch.' } : {}) }
            }
            this.assertConversationHistoryIdle(source, false, false)
            if (!['claude', 'codex', 'pi'].includes(source.metadata?.flavor ?? 'claude')) {
                throw new Error("This session's agent cannot be a portable branch source")
            }
            const machineId = source.metadata?.machineId
            const directory = source.metadata?.path
            const machine = machineId ? this.getMachineByNamespace(machineId, namespace) : undefined
            if (!machineId || !directory || !machine?.active) throw new Error('Source machine must be online')
            if (request.model) {
                const catalog = request.agent === 'claude'
                    ? await this.listClaudeModelsForMachine(machineId)
                    : await this.listCodexModelsForMachine(machineId)
                const models = 'availableModels' in catalog
                    ? catalog.availableModels?.map(model => model.value)
                    : 'models' in catalog ? catalog.models?.map(model => model.id) : []
                if (!catalog.success || !models?.includes(request.model)) throw new Error('Selected model is not available on the source machine')
            }
            // Catalog discovery is asynchronous; reject if a new turn began meanwhile.
            const latestSource = this.getSessionByNamespace(sessionId, namespace)
            if (!latestSource) throw new Error('Source session no longer exists')
            this.assertConversationHistoryIdle(latestSource, false, false)
            if (latestSource.metadata?.machineId !== machineId || latestSource.metadata?.path !== directory) {
                throw new Error('Source location changed; reopen the branch dialog')
            }
            // Freeze the invoked prefix before any asynchronous spawn work. Pending
            // inputs and subsequent source events can never enter this reference.
            const reference = buildBranchPrompt(this.store.messages.getAllMessages(sessionId), request,
                source.metadata?.flavor ?? 'claude')
            const branch = {
                sourceSessionId: sessionId, messageLocalId: request.messageLocalId, messageId: request.messageId,
                boundary: request.boundary, mode: 'visible-text' as const,
                requestFingerprint: fingerprint, state: 'launching' as const,
                createdAt: Date.now(), messageCount: reference.messageCount, workspace: request.workspace
            }
            this.sessionCache.getOrCreateSession(`machine-spawn:${childId}`, {
                path: directory, host: source.metadata?.host ?? 'unknown', machineId,
                flavor: request.agent, startedBy: 'runner', startedFromRunner: true,
                forkedFrom: sessionId, conversationBranch: branch,
                summary: { text: `Branch: ${source.metadata?.name ?? source.metadata?.summary?.text ?? 'Conversation'}`, updatedAt: Date.now() }
            }, null, namespace, request.model, undefined, undefined, childId)
            // Persist before dispatch so a lost RPC response never loses the
            // reference/instruction. A mature scheduled row is redelivered until
            // CLI acknowledgement, including after hub restart. A retry returns
            // this same child without spawning.
            const localId = `branch-${request.requestId}`
            const scheduledAt = Date.now()
            this.store.messages.addMessage(childId, {
                role: 'user', content: { type: 'text', text: reference.text },
                meta: { sentFrom: 'webapp', deliveryMode: 'queue' }
            }, localId, scheduledAt)
            let warning: string | undefined
            try {
                const spawn = await this.rpcGateway.spawnSession(
                    machineId, directory, request.agent, request.model,
                    undefined, undefined, request.workspace === 'worktree' ? 'worktree' : 'simple',
                    request.worktreeName, undefined, undefined, undefined, undefined,
                    undefined, undefined, undefined, 'remote', undefined, childId
                )
                if (spawn.type !== 'success') {
                    if (spawn.childStarted === false) {
                        await this.deleteSession(childId)
                        return { type: 'error', message: spawn.workspaceMissing ? `${spawn.message} Restore the workspace, then retry.` : spawn.message }
                    }
                    throw new Error(spawn.message)
                }
                if (spawn.sessionId !== childId) throw new Error('Runner returned a different branch session id')
                await this.sendMessage(childId, { text: reference.text, localId, scheduledAt, deliveryMode: 'queue' })
            } catch (error) {
                warning = `Launch outcome is uncertain. Inspect this child before retrying: ${error instanceof Error ? error.message : String(error)}`
            }
            // Merge with CLI metadata using version checks; never overwrite a native binding.
            for (let attempt = 0; attempt < 3; attempt++) {
                const child = this.sessionCache.refreshSession(childId)
                if (!child?.metadata) break
                const result = this.store.sessions.updateSessionMetadata(childId, {
                    ...child.metadata, conversationBranch: { ...branch, state: warning ? 'uncertain' : 'started' }
                }, child.metadataVersion, namespace, { touchUpdatedAt: false })
                if (result.result !== 'version-mismatch') break
            }
            this.sessionCache.refreshSession(childId)
            return { type: 'success', sessionId: childId, ...(warning ? { warning } : {}) }
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    async forkConversation(
        sessionId: string,
        namespace: string,
        messageLocalId?: string,
        latestCompleted = false,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string; code?: ForkBoundaryErrorCode }> {
        const candidate = this.sessionCache.getSessionByNamespace(sessionId, namespace)
        if (candidate?.metadata?.codexResumePending) {
            return { type: 'error', message: 'Codex resume startup is unconfirmed; retry resume or archive to confirm its process stopped before forking' }
        }
        if (this.archivedForkPending(sessionId, namespace) && (!candidate?.metadata?.codexArchivedFork || candidate.active)) {
            return { type: 'error', message: 'Archived fork is pending; wait for its child binding before creating another branch' }
        }
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            return await this.forkConversationUnlocked(sessionId, namespace, messageLocalId, latestCompleted, boundary)
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    /**
     * Re-check a fork-preview boundary against the live transcript, right
     * after the confirm lock is taken and before any flavor dispatch. Returns
     * a human-readable reason when the source moved since the preview.
     */
    /** Admission guards shared by the archived-fork confirm and its preview:
     *  a preview must never answer a boundary the confirm would refuse.
     *  Returns the machine binding the guards verified. */
    private assertArchivedForkEligible(source: Session, namespace: string, messageLocalId?: string): {
        machineId: string
        codexSessionId: string
        path: string
    } {
        const metadata = source.metadata
        // An attached runtime is the desktop's own thread: fork it there,
        // not through HAPI.
        if (metadata?.codexRuntime?.kind === 'attached') {
            throw new Error('Fork external threads in the owning desktop, then use hapi attach')
        }
        if (getArchivedFork(metadata?.flavor) !== 'codex-runner' || !metadata?.codexSessionId || !metadata.machineId || !metadata.path) {
            throw new Error('Inactive fork requires a Codex session with native history and a machine binding')
        }
        if (metadata.conversationHistoryDiverged) throw new Error('Conversation history is diverged; refuse further fork/rewind')
        if (this.store.messages.getUninvokedLocalMessages(source.id).length) throw new Error('Session has queued messages')
        const machine = this.getMachine(metadata.machineId)
        if (!machine?.active || machine.namespace !== namespace) throw new Error('Source machine is offline')
        if (!machine.metadata?.capabilities?.includes(MACHINE_CAPABILITIES.ForkArchivedCodex)) {
            throw new Error('Upgrade the source Runner to fork archived Codex sessions')
        }
        const attempt = metadata.codexArchivedFork
        if (attempt && attempt.boundaryLocalId !== messageLocalId) throw new Error('A previous archived fork is pending at another boundary; retry that fork first')
        return { machineId: metadata.machineId, codexSessionId: metadata.codexSessionId, path: metadata.path }
    }

    private boundaryMovedReason(
        sessionId: string,
        source: Session,
        boundary: ForkBoundary,
        expectedMode: ForkBoundary['mode'],
        messageLocalId?: string
    ): string | null {
        if (boundary.mode !== expectedMode) {
            return `Boundary token describes a ${boundary.mode} boundary, not ${expectedMode}`
        }
        if ((expectedMode === 'message' || expectedMode === 'rewind') && boundary.messageLocalId !== messageLocalId) {
            return 'Boundary token does not match the requested message'
        }
        // The preview chose its admission path (live guards vs archived-fork
        // rules) from the source's active state; a transition between preview
        // and confirm routes the confirm onto a path the token was not minted
        // for: an inactive source fails the archived-fork admission (or forks
        // archived state that ignores a live cut), a reopened one runs the
        // live path with an archived cut.
        if (boundary.sourceActive !== undefined && boundary.sourceActive !== source.active) {
            return boundary.sourceActive
                ? 'The source session stopped running since the preview'
                : 'The source session was reopened since the preview'
        }
        if (boundary.epoch !== this.store.messages.getMessageEpoch(sessionId)) {
            return 'Conversation history changed since the preview'
        }
        const rows = this.store.messages.getAllMessages(sessionId)
        switch (boundary.mode) {
            case 'current':
                if (invokedTailSeq(rows) > boundary.tailSeq) {
                    return 'New conversation rows appeared since the preview'
                }
                if (source.thinking) {
                    return 'The source session started running since the preview'
                }
                break
            case 'message': {
                const boundaryRow = rows.find((row) => row.localId === boundary.messageLocalId)
                if (!boundaryRow || boundaryRow.invokedAt == null) {
                    return 'The boundary message is no longer part of the invoked history'
                }
                // A live message fork must still be idle at confirm unless the
                // flavor forks completed turns while running; without this the
                // busy rejection surfaces as an uncoded dead end.
                if (source.thinking && getForkWhileRunning(this.resolveFlavor(source)) !== 'codex-shared-turns') {
                    return 'The source session started running since the preview'
                }
                break
            }
            case 'latestCompleted':
                // The pinned native turn is re-verified by the runner against
                // native history; epoch covers hub-side truncation.
                // A latestCompleted token is only minted for a running source,
                // so an inactive source at confirm means the runner exited:
                // refresh instead of confirming into the archived path, which
                // ignores the pin.
                if (!source.active) {
                    return 'The source session stopped running since the preview'
                }
                break
            case 'rewind':
                if (invokedTailSeq(rows) > boundary.tailSeq) {
                    return 'New conversation rows appeared since the preview'
                }
                // The rewind confirm demands an idle source; a thinking edge
                // would otherwise fail as an uncoded 'Session is busy'.
                if (source.thinking) {
                    return 'The source session started running since the preview'
                }
                break
        }
        return null
    }

    /**
     * Read-only fork/rewind preview answered by the boundary owner. Runs the
     * same admission guards as confirm, without taking the history-action
     * lock, so previewing never blocks or races a concurrent confirm.
     */
    async forkPreview(
        sessionId: string,
        namespace: string,
        intent: ForkPreviewRequest['intent'],
        messageLocalId?: string
    ): Promise<{ type: 'success'; preview: ForkPreviewResponse } | { type: 'error'; message: string }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        const source = access.session
        const flavor = this.resolveFlavor(source)
        const history = source.metadata?.capabilities?.conversationHistory
        const guardError = (error: unknown) =>
            ({ type: 'error' as const, message: error instanceof Error ? error.message : String(error) })

        if (intent === 'rewind') {
            if (!source.active) {
                return { type: 'error', message: 'Rewind is not supported for this session' }
            }
            try {
                this.assertConversationHistoryIdle(source)
            } catch (error) {
                return guardError(error)
            }
            if (history?.rewindToMessage !== true) {
                return { type: 'error', message: 'Rewind is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
            } catch (error) {
                return guardError(error)
            }
            return this.buildForkPreviewResponse(sessionId, source, flavor, 'rewind', messageLocalId)
        }

        // Mirror forkConversation's admission guards on the fork intents: the
        // preview must never open a dialog whose confirm the engine refuses
        // outright. (The rewind confirm runs its own guards, so rewind
        // previews keep theirs.)
        if (source.metadata?.codexResumePending) {
            return { type: 'error', message: 'Codex resume startup is unconfirmed; retry resume or archive to confirm its process stopped before forking' }
        }
        if (this.archivedForkPending(sessionId, namespace) && (!source.metadata?.codexArchivedFork || source.active)) {
            return { type: 'error', message: 'Archived fork is pending; wait for its child binding before creating another branch' }
        }

        if (!source.active) {
            // Archived fork is hub-decided and the transcript is static; run
            // the same admission guards as the confirm so the preview cannot
            // answer a boundary the confirm would refuse.
            try {
                this.assertArchivedForkEligible(source, namespace, intent === 'message' ? messageLocalId : undefined)
            } catch (error) {
                return guardError(error)
            }
            if (intent === 'message') {
                try {
                    this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
                } catch (error) {
                    return guardError(error)
                }
                // forkArchivedCodexSession resolves the native turn from a
                // pending attempt or the conversationHistoryTurns map and
                // throws 'No native history point' without either; refuse the
                // same message up front.
                if (!source.metadata?.codexArchivedFork
                    && !source.metadata?.conversationHistoryTurns?.[messageLocalId!]) {
                    return { type: 'error', message: 'No native history point for this message' }
                }
            }
            return this.buildForkPreviewResponse(sessionId, source, flavor, intent === 'message' ? 'message' : 'current', messageLocalId)
        }

        // The hub resolves the mode from the live session; a running source
        // that forks completed turns while running and has a verified
        // completed turn previews through that turn.
        const forksCompletedTurnsWhileRunning = getForkWhileRunning(flavor) === 'codex-shared-turns'
        let mode: 'current' | 'message' | 'latestCompleted' = intent === 'message' ? 'message' : 'current'
        if (intent === 'current' && forksCompletedTurnsWhileRunning && source.thinking
            && history?.forkLatestCompleted === true) {
            mode = 'latestCompleted'
        }

        try {
            this.assertConversationHistoryIdle(source,
                (Boolean(messageLocalId) || mode === 'latestCompleted') && forksCompletedTurnsWhileRunning)
        } catch (error) {
            return guardError(error)
        }

        if (mode === 'message') {
            if (history?.forkAtMessage !== true) {
                return { type: 'error', message: 'Historical fork is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId!)
            } catch (error) {
                return guardError(error)
            }
        } else if (mode === 'latestCompleted') {
            // latestCompleted is CLI-decided: an old runner cannot answer it
            // without re-introducing the drift the preview exists to prevent.
            if (history?.forkPreview !== true) {
                return { type: 'error', message: 'Update the runner to preview this fork' }
            }
        } else if (history?.forkCurrent !== true) {
            return { type: 'error', message: 'Fork current is not supported for this session' }
        }

        return this.buildForkPreviewResponse(sessionId, source, flavor, mode, messageLocalId)
    }

    private async buildForkPreviewResponse(
        sessionId: string,
        source: Session,
        flavor: AgentFlavor,
        mode: ForkBoundary['mode'],
        messageLocalId?: string
    ): Promise<{ type: 'success'; preview: ForkPreviewResponse } | { type: 'error'; message: string }> {
        // A preview-capable shared runtime decides its own boundary: ask it
        // where the native history cut sits instead of mirroring it from hub
        // rows. Every other flavor is hub-decided and answered from rows.
        let nativeCut: { nativeTurnId?: string; cutBeforeLocalId?: string } = {}
        let rows = this.store.messages.getAllMessages(sessionId)
        if (mode !== 'rewind' && source.active && getForkPreviewCut(flavor) === 'runner'
            && source.metadata?.capabilities?.conversationHistory?.forkPreview === true) {
            // The native cut and the hub transcript must describe the same
            // history: fingerprint the transcript before the boundary RPC and
            // reject when a turn completes in between, so the token never pins
            // a tail the sampled cut does not cover (same guard as the
            // OpenCode rewind reservation).
            const fingerprintBefore = hashOpenCodeRewindTranscript(rows)
            try {
                nativeCut = await this.rpcGateway.previewForkBoundary(sessionId,
                    mode === 'message' ? { mode, messageLocalId } : { mode })
            } catch (error) {
                return { type: 'error', message: error instanceof Error ? error.message : String(error) }
            }
            rows = this.store.messages.getAllMessages(sessionId)
            if (hashOpenCodeRewindTranscript(rows) !== fingerprintBefore) {
                return { type: 'error', message: 'The source conversation changed while the preview was prepared; try again' }
            }
        }
        let resolved: ResolvedBoundary<StoredMessage>
        try {
            resolved = mode === 'rewind'
                ? resolveRewindBoundary(rows, messageLocalId!)
                : resolveForkBoundary(rows, { mode, messageLocalId, cutBeforeLocalId: nativeCut.cutBeforeLocalId })
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        const toRow = (message: StoredMessage): ForkPreviewRow =>
            ({ id: message.id, seq: message.seq, localId: message.localId, content: message.content, createdAt: message.createdAt, invokedAt: message.invokedAt })
        const keptTail = resolved.prefix.slice(-FORK_PREVIEW_TAIL_ROWS).map(toRow)
        const excluded = mode === 'rewind'
            ? resolved.excluded.slice(0, FORK_PREVIEW_TAIL_ROWS).map(toRow)
            : resolved.excluded.slice(0, 1).map(toRow)
        const preview: ForkPreviewResponse = {
            mode,
            boundary: {
                v: 1,
                mode,
                ...(messageLocalId && (mode === 'message' || mode === 'rewind') ? { messageLocalId } : {}),
                ...(nativeCut.nativeTurnId ? { nativeTurnId: nativeCut.nativeTurnId } : {}),
                sourceActive: source.active,
                epoch: this.store.messages.getMessageEpoch(sessionId),
                tailSeq: resolved.tailSeq
            },
            keptTail,
            excluded,
            counts: { kept: resolved.prefix.length, excluded: resolved.excluded.length }
        }
        return { type: 'success', preview }
    }

    private async forkConversationUnlocked(
        sessionId: string,
        namespace: string,
        messageLocalId?: string,
        latestCompleted = false,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success'; sessionId: string } | { type: 'error'; message: string; code?: ForkBoundaryErrorCode }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        let source = access.session
        if (boundary) {
            const expectedMode: ForkBoundary['mode'] = messageLocalId ? 'message' : latestCompleted ? 'latestCompleted' : 'current'
            const moved = this.boundaryMovedReason(sessionId, source, boundary, expectedMode, messageLocalId)
            if (moved) {
                return { type: 'error', message: moved, code: 'boundary_moved' }
            }
        }
        const forksCompletedTurnsWhileRunning = getForkWhileRunning(this.resolveFlavor(source)) === 'codex-shared-turns'
        if (latestCompleted && (messageLocalId || !source.active || !forksCompletedTurnsWhileRunning
            || source.metadata?.capabilities?.conversationHistory?.forkLatestCompleted !== true)) {
            return { type: 'error', message: 'No verified completed turn is available for this session' }
        }
        if (!source.active) return this.forkArchivedCodexSession(source, namespace, messageLocalId)
        try {
            this.assertConversationHistoryIdle(source, (Boolean(messageLocalId) || latestCompleted) && forksCompletedTurnsWhileRunning)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }

        const history = source.metadata?.capabilities?.conversationHistory
        if (messageLocalId) {
            if (history?.forkAtMessage !== true) {
                return { type: 'error', message: 'Historical fork is not supported for this session' }
            }
            try {
                this.assertInvokedHistoryBoundary(sessionId, messageLocalId)
            } catch (error) {
                return { type: 'error', message: error instanceof Error ? error.message : String(error) }
            }
        } else if (history?.forkCurrent !== true) {
            return { type: 'error', message: 'Fork current is not supported for this session' }
        }

        const machineId = source.metadata?.machineId
        const directory = source.metadata?.path
        if (!machineId || !directory) {
            return { type: 'error', message: 'Session is missing machine or path metadata' }
        }

        let rpcResult: Awaited<ReturnType<RpcGateway['forkConversation']>>
        try {
            rpcResult = await this.rpcGateway.forkConversation(
                sessionId,
                latestCompleted
                    ? { latestCompleted: true, ...(boundary?.nativeTurnId ? { lastTurnId: boundary.nativeTurnId } : {}) }
                    : messageLocalId
                        ? { messageLocalId }
                        : boundary?.nativeTurnId ? { lastTurnId: boundary.nativeTurnId } : {}
            )
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }

        if (
            rpcResult &&
            typeof rpcResult === 'object' &&
            'error' in rpcResult &&
            typeof rpcResult.error === 'string' &&
            rpcResult.error.trim()
        ) {
            return { type: 'error', message: rpcResult.error }
        }

        if (
            !rpcResult ||
            typeof rpcResult !== 'object' ||
            !('nativeSessionId' in rpcResult) ||
            !rpcResult.nativeSessionId
        ) {
            return { type: 'error', message: 'Native fork did not return a session id' }
        }
        if (latestCompleted && (!rpcResult.sessionId || !rpcResult.completedTurnId)) {
            return { type: 'error', message: 'Runner did not verify the completed-turn fork boundary' }
        }
        if (rpcResult.sessionId) {
            const child = await this.validateSharedChild(source, rpcResult.sessionId, rpcResult.nativeSessionId)
            if (!child || child.metadata?.forkedFrom !== sessionId) return { type: 'error', message: 'Invalid shared-runtime fork binding' }
            this.restoreForkSummaryMetadata(child.id, namespace, buildForkSessionSummary(source.metadata))
            return { type: 'success', sessionId: child.id }
        }

        // Native fork RPC can race CLI metadata/transcript updates. Construct
        // the child only from a fresh source snapshot, never the pre-RPC row.
        const refreshedSource = this.sessionCache.refreshSession(sessionId)
        if (!refreshedSource || refreshedSource.namespace !== namespace) {
            return { type: 'error', message: 'Source session disappeared after native fork' }
        }
        source = refreshedSource

        const flavor = this.resolveFlavor(source)
        const forkChild = getForkChild(flavor)
        if (forkChild?.binding === 'opencode-checkpoint'
            && (rpcResult.opencodeHistoryCheckpoint?.sessionId !== rpcResult.nativeSessionId
                || rpcResult.opencodeHistoryCheckpoint.localMessageIds?.length !== 0
                || rpcResult.opencodeHistoryCheckpoint.localPublicationPending)) {
            return { type: 'error', message: 'OpenCode fork did not return a verified child history checkpoint' }
        }
        const childId = randomUUID()
        let prefix
        try {
            prefix = resolveForkBoundary(this.store.messages.getAllMessages(sessionId), {
                mode: messageLocalId ? 'message' : 'current',
                messageLocalId
            }).prefix
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        const copiedLocalIds = new Set(
            prefix.flatMap((message) => (message.localId ? [message.localId] : []))
        )
        const forkSummary = buildForkSessionSummary(source.metadata)
        const childMetadata: Record<string, unknown> = {
            path: directory,
            host: source.metadata?.host ?? 'unknown',
            machineId,
            flavor,
            ...(forkSummary ? { summary: forkSummary } : {}),
            forkedFrom: sessionId,
            startedBy: 'runner',
            capabilities: source.metadata?.capabilities,
            conversationHistoryPoints: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryPoints ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryIndexes: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryIndexes ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryTurns: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryTurns ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            ),
            conversationHistoryEntryIds: Object.fromEntries(
                Object.entries(source.metadata?.conversationHistoryEntryIds ?? {})
                    .filter(([localId]) => copiedLocalIds.has(localId))
            )
        }
        const nativeIdField = getNativeSessionIdField(flavor)
        if (forkChild?.binding === 'rpc-native-id') {
            childMetadata[nativeIdField] = rpcResult.nativeSessionId
            if (flavor === 'grok') childMetadata.grokCommand = source.metadata?.grokCommand
        } else if (forkChild?.binding === 'opencode-checkpoint') {
            childMetadata.opencodeHistoryCheckpoint = rpcResult.opencodeHistoryCheckpoint
            childMetadata.opencodeForkPending = true
        } else if (forkChild?.binding === 'claude-fork-session') {
            // The child binds its own forked id after --fork-session starts.
            childMetadata[nativeIdField] = rpcResult.forkSession ? undefined : rpcResult.nativeSessionId
            if (rpcResult.forkSession === true && typeof rpcResult.nativeSessionId === 'string') {
                childMetadata.claudeAwaitingTranscript = true
                childMetadata.claudePendingForkSourceId = rpcResult.nativeSessionId
                if (typeof rpcResult.resumeSessionAt === 'string' && rpcResult.resumeSessionAt.trim()) {
                    childMetadata.claudePendingForkResumeAt = rpcResult.resumeSessionAt
                }
            }
        }

        // A native fork that already carries the branch's authoritative model
        // and thinking state (Pi) must not get the source wrapper's current
        // overrides replayed; the resumed child reports its own state.
        const keepsNativeSettings = forkChild?.nativeSettings === 'model-and-effort'
        const forkModel = keepsNativeSettings ? undefined : source.model ?? undefined
        const forkEffort = keepsNativeSettings ? undefined : source.effort ?? undefined
        const forkReasoningEffort = keepsNativeSettings ? undefined : source.modelReasoningEffort ?? undefined

        let childCreated = false
        let spawnAttempted = false
        try {
            this.sessionCache.getOrCreateSession(
                `fork:${childId}`,
                childMetadata,
                null,
                namespace,
                forkModel,
                forkEffort,
                forkReasoningEffort,
                childId
            )
            childCreated = true

            // Native fork keeps agent context, but the new HAPI row starts empty.
            // Hydrate the transcript prefix so web navigation is not a blank thread.
            this.store.messages.copyMessagesToSession(
                childId,
                prefix.map((message) => ({
                    content: message.content,
                    createdAt: message.createdAt,
                    localId: message.localId,
                    invokedAt: message.invokedAt,
                    scheduledAt: message.scheduledAt,
                    // Carried, not dropped: without these, a copied footer's
                    // position is judged on `createdAt` (the runner's own
                    // clock) instead of real hub arrival, which can place a
                    // slow-to-report footer "before" the prompt that
                    // actually preceded its arrival and read it as already
                    // answered (#1717 cold-review round 34).
                    receivedAt: message.receivedAt,
                    agentDelivered: message.agentDelivered,
                    joinedTurn: message.joinedTurn
                }))
            )
            this.sessionCache.rebuildTodosFromTranscript(childId)
            this.sessionCache.refreshSession(childId)

            spawnAttempted = true
            const spawn = await this.rpcGateway.spawnSession(
                machineId,
                directory,
                flavor,
                forkModel,
                forkReasoningEffort,
                undefined,
                'simple',
                undefined,
                rpcResult.nativeSessionId,
                forkEffort,
                source.permissionMode,
                source.serviceTier ?? undefined,
                childId,
                source.collaborationMode,
                undefined,
                undefined,
                rpcResult.forkSession === true,
                undefined,
                rpcResult.resumeSessionAt
            )
            if (spawn.type !== 'success') {
                if (spawn.type === 'error' && spawn.childStarted === false) {
                    // Confirmed pre-exec rejection (e.g. the missing-workspace
                    // approval gate) never started a process - skip the
                    // stop RPC in cleanup, which would otherwise report
                    // 'unknown' for a child the runner never tracked and
                    // mask this diagnostic with an unconfirmed-termination
                    // cleanup error.
                    spawnAttempted = false
                }
                throw new Error(spawn.workspaceMissing ? `${spawn.message} Restore the workspace, then retry the same fork.` : spawn.message)
            }
            // CLI bootstrap can replace the provisional fork metadata before
            // the child becomes ready. Restore the generated fork title only
            // when startup left the child without an explicit title or summary.
            this.restoreForkSummaryMetadata(childId, namespace, forkSummary)

            const readiness = forkChild?.readiness
            // A --fork-session fork is spawn+flag, not an RPC-time snapshot.
            // Keep the source history lock (caller holds
            // historyActionsInFlight) until the child binds a distinct native
            // id; otherwise the source can advance before the fork
            // materializes.
            if (readiness?.await === 'claude-distinct-native-id' && rpcResult.forkSession === true) {
                const bound = await this.waitForDistinctNativeForkBound(childId, rpcResult.nativeSessionId, nativeIdField)
                if (!bound) {
                    throw new Error(`${getFlavorLabel(flavor)} fork did not materialize before timeout`)
                }
            }

            // A fork made at RPC time can still fall back to a blank session
            // if the child fails to load it. Do not report success until the
            // child is bound to the exact forked native id. A child that seeds
            // its id from the resume id before it loads (OpenCode) also waits
            // for its validated session-ready event.
            if (readiness?.await === 'exact-native-id') {
                const bound = await this.waitForExactNativeForkBound(
                    childId, rpcResult.nativeSessionId, nativeIdField, readiness.sessionReady
                )
                if (!bound) {
                    throw new Error(`${getFlavorLabel(flavor)} fork could not load the forked native session`)
                }
            }

            if (forkChild?.binding === 'opencode-checkpoint') {
                this.completeOpencodeForkValidation(childId, namespace)
            }

            return { type: 'success', sessionId: childId }
        } catch (error) {
            if (childCreated) {
                try {
                    await this.cleanupFailedForkChild(childId, machineId, spawnAttempted)
                } catch (cleanupError) {
                    const message = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
                    return { type: 'error', message: `Fork failed; child cleanup was not confirmed: ${message}` }
                }
            }
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
    }

    /** Kill an active fork child (if any) then delete the HAPI row. */
    private async cleanupFailedForkChild(
        childId: string,
        machineId: string,
        spawnAttempted: boolean
    ): Promise<void> {
        if (spawnAttempted) {
            const status = await this.rpcGateway.stopRunnerSession(machineId, childId)
            if (status === 'still_alive' || status === 'unknown') {
                throw new Error('Fork child termination was not confirmed')
            }
        }
        const child = this.sessionCache.refreshSession(childId)
        if (child?.active) {
            this.handleSessionEnd({ sid: childId, time: Date.now(), reason: 'error' })
        }
        await this.deleteSession(childId)
    }

    async rewindConversation(
        sessionId: string,
        namespace: string,
        messageLocalId: string,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success' } | { type: 'error'; message: string; code?: RewindConversationErrorCode; hydrateFailed?: boolean }> {
        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Conversation history action already in progress' }
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            return await this.rewindConversationUnlocked(sessionId, namespace, messageLocalId, boundary)
        } finally {
            this.historyActionsInFlight.delete(sessionId)
        }
    }

    /**
     * Hub-restart recovery for interrupted Claude rewind RPCs: if a committed
     * `claudeRewind` intent persisted in metadata still has its boundary in SQLite,
     * apply the idempotent transcript cut before accepting CLI or user traffic.
     */
    private reconcilePendingClaudeRewinds(): void {
        for (const session of this.sessionCache.getSessions()) {
            this.reconcilePendingClaudeRewind(session)
        }
    }

    /** Clear the in-flight RPC marker only if it still belongs to the same rewind request. */
    private clearClaudeRewindInFlight(sessionId: string, messageLocalId: string): void {
        if (this.claudeRewindRpcsInFlight.get(sessionId) === messageLocalId) {
            this.claudeRewindRpcsInFlight.delete(sessionId)
        }
    }

    /** Idempotently reconcile a persisted claudeRewind intent when no matching rewind RPC is active. */
    private reconcilePendingClaudeRewind(session: Session | undefined): void {
        if (!session) {
            return
        }
        const stored = this.store.sessions.getSession(session.id)
        const rawMetadata = asRecord(stored?.metadata)
        const hasRawRewind = rawMetadata !== null && rawMetadata.claudeRewind !== undefined
        const intent = session.metadata?.claudeRewind
        if (!intent && !hasRawRewind) {
            return
        }
        if (session.metadata?.conversationHistoryDiverged === true || rawMetadata?.conversationHistoryDiverged === true) {
            return
        }

        const truncateFromLocalId = typeof intent?.truncateFromLocalId === 'string' && intent.truncateFromLocalId.length > 0
            ? intent.truncateFromLocalId
            : null
        if (truncateFromLocalId && this.claudeRewindRpcsInFlight.get(session.id) === truncateFromLocalId) {
            return
        }
        if (!truncateFromLocalId) {
            if (session.metadata) {
                this.markConversationHistoryDiverged(session.id, session.namespace)
            } else if (rawMetadata && stored) {
                const { claudeRewind: _invalid, ...rest } = rawMetadata
                this.store.sessions.updateSessionMetadata(
                    session.id,
                    { ...rest, conversationHistoryDiverged: true } as unknown as Session['metadata'],
                    stored.metadataVersion,
                    session.namespace,
                    { touchUpdatedAt: false }
                )
                this.sessionCache.refreshSession(session.id)
            }
            return
        }

        const states = this.store.messages.getLocalMessageStates(session.id, [truncateFromLocalId])
        if (states.length === 0) {
            // Already truncated (RPC reply, catch recovery, or prior startup).
            // Record the commitment so the CLI's native proof can clear the
            // intent instead of holding it until the next restart.
            this.markClaudeRewindCutApplied(session.id, session.namespace, truncateFromLocalId)
            return
        }

        const targetState = states[0]
        // The cut is bounded by the intent's discardedThroughSeq: uninvoked
        // rows queued after that bound are newer input the recovery cut must
        // preserve, not evidence of an unsafe transcript. Intents without a
        // bound (written by an older CLI or hub) cut unbounded, so any
        // uninvoked row still blocks the cut.
        const discardedThroughSeq = intent?.discardedThroughSeq
        const uninvokedMessages = this.store.messages.getUninvokedLocalMessages(session.id)
        const hasUninvokedMessages = discardedThroughSeq === undefined
            ? uninvokedMessages.length > 0
            : uninvokedMessages.some((message) => message.seq <= discardedThroughSeq)
        const canRestoreRewindHistory = getRewindHistoryRestore(session.metadata?.flavor) === 'pending-intent'
        if (!canRestoreRewindHistory || targetState?.invokedAt == null || hasUninvokedMessages) {
            this.markConversationHistoryDiverged(session.id, session.namespace)
            return
        }

        try {
            this.truncateHubTranscriptFrom(session.id, session.namespace, truncateFromLocalId, intent?.discardedThroughSeq)
        } catch {
            this.markConversationHistoryDiverged(session.id, session.namespace)
        }
    }

    /**
     * Hub-side half of a rewind: delete the transcript from the keyed localId
     * on, refresh derived state, and tell clients to refetch. Runs once, at
     * rewind-RPC success — the native re-arm is the CLI's durable intent, so
     * no later metadata-driven truncation pass can eat post-rewind turns.
     * `discardedThroughSeq` is the newest row that existed when the rewind was
     * dispatched: a delayed or recovery cut never deletes rows created later.
     */
    private truncateHubTranscriptFrom(
        sessionId: string,
        namespace: string,
        truncateFromLocalId: string,
        discardedThroughSeq?: number
    ): void {
        this.store.messages.truncateMessagesFromLocalId(sessionId, truncateFromLocalId, [], discardedThroughSeq)
        this.scrubHistoryLocators(sessionId, namespace)
        this.sessionCache.rebuildTodosFromTranscript(sessionId)
        this.reconcileNotifySignalAfterTruncate(sessionId)
        this.markClaudeRewindCutApplied(sessionId, namespace, truncateFromLocalId)
        this.eventPublisher.emit({
            type: 'messages-invalidated',
            sessionId,
            namespace,
            reason: 'rewind',
            truncateFromLocalId
        })
        this.sessionCache.refreshSession(sessionId)
    }

    /**
     * Record on the intent that this hub has applied the transcript cut.
     *
     * The CLI owns the native branch and deletes the intent as soon as its
     * proof (post-rewind input re-parented onto the kept boundary) lands. A
     * transient disconnect can drop the rewind RPC reply, so the proof may be
     * observed while the hub cut has not happened yet: the pending guard then
     * skips reconciliation for this hub process, and the deletion would leave
     * the transcript mismatched with no intent left to repair it. The marker
     * is what lets the CLI tell the two apart - it only clears the intent once
     * the cut is confirmed, so the timeout/reconnect reconcile still finds it.
     */
    private markClaudeRewindCutApplied(sessionId: string, namespace: string, truncateFromLocalId: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            const intent = asRecord(session.metadata.claudeRewind)
            if (intent === null || intent.truncateFromLocalId !== truncateFromLocalId || intent.hubCutApplied === true) return
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...session.metadata, claudeRewind: { ...intent, hubCutApplied: true } },
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                // A CLI holding native proof clears the intent on this update;
                // without the push it waits for its next write or a reconnect,
                // keeping fork/rewind blocked on an already-applied cut.
                this.emitCliSessionMetadataUpdate(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
        }
    }

    /**
     * A `claudeRewind` intent visible in hub metadata means the rewind is
     * committed: the CLI's unknown-outcome settlement arms the native boundary
     * as soon as it sees the intent (flush timeout released the local launch),
     * so the hub transcript cut has to happen here too. The RPC reply can be a
     * rejection that was produced after the write landed; deleting the intent
     * then would leave the hub with turns the native side already dropped.
     * Returns the truncate key when that committed intent matches the request.
     */
    private committedClaudeRewindLocalId(sessionId: string, messageLocalId: string): string | null {
        const intent = asRecord(asRecord(this.sessionCache.refreshSession(sessionId)?.metadata)?.claudeRewind)
        const truncateFromLocalId = typeof intent?.truncateFromLocalId === 'string' && intent.truncateFromLocalId.length > 0
            ? intent.truncateFromLocalId
            : null
        return truncateFromLocalId === messageLocalId ? truncateFromLocalId : null
    }

    /**
     * Drop a `claudeRewind` intent that the RPC outcome proved was never
     * committed: this rewind's own target (`messageLocalId`), or a stale
     * intent for an older target whose retrying metadata write lost its
     * version race (that write's rejection finds nothing matching and lands
     * here). Leaving one behind would arm a bogus native boundary on the next
     * start and block history actions behind the pending-rewind guard.
     */
    private clearUncommittedClaudeRewind(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!session?.metadata) return
            if (asRecord(session.metadata.claudeRewind) === null) return

            const { claudeRewind: _cleared, ...nextMetadata } = session.metadata
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                session.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') return
        }
    }

    private async rewindConversationUnlocked(
        sessionId: string,
        namespace: string,
        messageLocalId: string,
        boundary?: ForkBoundary
    ): Promise<{ type: 'success' } | { type: 'error'; message: string; code?: RewindConversationErrorCode; hydrateFailed?: boolean }> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'not-found' ? 'Session not found' : 'Access denied' }
        }
        const session = access.session
        if (boundary) {
            const moved = this.boundaryMovedReason(sessionId, session, boundary, 'rewind', messageLocalId)
            if (moved) {
                return { type: 'error', message: moved, code: 'boundary_moved' }
            }
        }
        try {
            this.assertConversationHistoryIdle(session)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }
        if (session.metadata?.capabilities?.conversationHistory?.rewindToMessage !== true) {
            return { type: 'error', message: 'Rewind is not supported for this session' }
        }
        try {
            this.assertInvokedHistoryBoundary(sessionId, messageLocalId)
        } catch (error) {
            return { type: 'error', message: error instanceof Error ? error.message : String(error) }
        }

        if (getRewindProtocol(session.metadata?.flavor) === 'opencode-reconciled') return await this.rewindOpenCode(session, namespace, messageLocalId)

        this.claudeRewindRpcsInFlight.set(sessionId, messageLocalId)
        // The CLI persists this bound with its intent, so recovery after a
        // lost reply or a hub restart cuts exactly what was discarded now.
        const discardedThroughSeq = this.store.messages.getMaxSeq(sessionId)
        let rpcResult: Awaited<ReturnType<RpcGateway['rewindConversation']>>
        try {
            rpcResult = await this.rpcGateway.rewindConversation(sessionId, { messageLocalId, discardedThroughSeq })
        } catch (error) {
            // Crash window: the runner persists the durable rewind intent
            // BEFORE it starts the restart teardown, and the native branch
            // re-arms from that intent on the next start. If the intent for
            // exactly this rewind is already visible here, the rewind is
            // committed - truncate now (idempotent with the success path)
            // instead of leaving the hub transcript diverged from the native
            // side that will inevitably cut the same turns.
            try {
                this.sessionCache.refreshSession(sessionId)
                const intent = this.getSession(sessionId)?.metadata?.claudeRewind as { truncateFromLocalId?: string } | undefined
                if (intent?.truncateFromLocalId === messageLocalId) {
                    try {
                        this.truncateHubTranscriptFrom(sessionId, namespace, messageLocalId, discardedThroughSeq)
                        return { type: 'success' }
                    } catch {
                        // Fall through: the diverged marker below is the honest state.
                    }
                }
                if (!(error instanceof RpcTargetMissingError)) {
                    this.markConversationHistoryDiverged(sessionId, namespace)
                    return {
                        type: 'error',
                        hydrateFailed: true,
                        message: 'Rewind outcome is unknown; session history requires reconciliation'
                    }
                }
                return { type: 'error', message: error.message }
            } finally {
                this.clearClaudeRewindInFlight(sessionId, messageLocalId)
            }
        }

        try {
            if (rpcResult?.success !== true) {
                // The write can land while the RPC reply is still a rejection
                // (the CLI aborts the retrying write on a flush timeout but the
                // first attempt persisted). A rejection then must not delete an
                // intent that the CLI's local settlement already consumed:
                // treat it as committed and reconcile the cut idempotently.
                // (The lost-RPC catch above does the same.)
                const committedLocalId = this.committedClaudeRewindLocalId(sessionId, messageLocalId)
                if (committedLocalId) {
                    // Nothing to truncate (already cut) or the boundary is gone:
                    // the native side already dropped those turns either way.
                    try {
                        this.truncateHubTranscriptFrom(sessionId, namespace, committedLocalId, discardedThroughSeq)
                    } catch {
                        // Preserve the committed intent: the startup reconcile
                        // owns the cut once the transcript is repairable again.
                    }
                    return { type: 'success' }
                }
                this.clearUncommittedClaudeRewind(sessionId, namespace)
                return {
                    type: 'error',
                    message: rpcResult?.error ?? 'Native rewind failed',
                    ...(rpcResult?.success === false && rpcResult.code ? { code: rpcResult.code } : {})
                }
            }
        } finally {
            this.clearClaudeRewindInFlight(sessionId, messageLocalId)
        }

        try {
            this.truncateHubTranscriptFrom(sessionId, namespace, rpcResult.truncateFromLocalId ?? messageLocalId, discardedThroughSeq)
            return { type: 'success' }
        } catch (error) {
            // Native history already changed; refuse further history actions until repaired.
            this.markConversationHistoryDiverged(sessionId, namespace)
            return {
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
                hydrateFailed: true
            }
        }
    }

    private openCodeRewindPending(sessionId: string): boolean {
        const phase = (this.store.sessions.getSession(sessionId)?.metadata as Session['metadata'])?.opencodeRewind?.phase
        return phase === 'reserved' || phase === 'prepared' || phase === 'unknown'
    }

    private async rewindOpenCode(session: Session, namespace: string, localId: string): Promise<{ type: 'success' } | { type: 'error'; message: string }> {
        const current = this.store.sessions.getSession(session.id)!
        const metadata = MetadataSchema.parse(current.metadata)
        const checkpoint = metadata.opencodeHistoryCheckpoint
        const index = metadata.conversationHistoryIndexes?.[localId]
        const nativeMessageId = index === undefined ? undefined : checkpoint?.userMessageIds[index]
        if (!metadata.opencodeWorkerId || !metadata.opencodeWorkerProcess
            || metadata.opencodeWorkerProcess.workerId !== metadata.opencodeWorkerId
            || !checkpoint || !nativeMessageId || checkpoint.localPublicationPending
            || checkpoint.localMessageIds === undefined || checkpoint.sessionId !== metadata.opencodeSessionId) {
            return { type: 'error', message: 'OpenCode rewind requires a verified native boundary and worker' }
        }
        const messages = this.store.messages.getAllMessages(session.id)
        const boundary = messages.find(m => m.localId === localId && m.invokedAt != null)
        if (!boundary) return { type: 'error', message: 'History boundary is not invoked' }
        const operation: OpenCodeRewindOperation = { operationId: randomUUID(), nativeSessionId: checkpoint.sessionId,
            workerId: metadata.opencodeWorkerId, workerPid: metadata.opencodeWorkerProcess.pid, workerStartMarker: metadata.opencodeWorkerProcess.startMarker,
            requestedLocalId: localId, nativeMessageId, cutoffSeq: boundary.seq,
            sourceEpoch: this.store.messages.getMessageEpoch(session.id), sourceMaxSeq: Math.max(0, ...messages.map(m => m.seq)),
            sourceTranscriptHash: hashOpenCodeRewindTranscript(messages),
            reservationVersion: current.metadataVersion + 1, phase: 'reserved' }
        // Durable reservation before the first native/RPC await. No generic
        // metadata retry can reserve against a different source version.
        const reserved = this.store.sessions.updateSessionMetadata(session.id, { ...metadata, opencodeRewind: operation }, current.metadataVersion, namespace)
        if (reserved.result !== 'success') return { type: 'error', message: 'OpenCode source metadata changed before reservation' }
        this.sessionCache.refreshSession(session.id)
        try {
            await this.rpcGateway.rewindConversation(session.id, { messageLocalId: localId, opencodeRewind: operation })
        } catch { /* durable state below is authoritative, never an RPC success alone */ }
        const latest = (this.store.sessions.getSession(session.id)?.metadata as Session['metadata'])?.opencodeRewind
        if (latest?.operationId === operation.operationId && latest.phase === 'committed') return { type: 'success' }
        return { type: 'error', message: 'OpenCode rewind remains blocked pending native/Hub reconciliation' }
    }

    reportOpenCodeRewind(sessionId: string, namespace: string, report: OpenCodeRewindReport, expectedVersion: number): OpenCodeRewindOperation {
        let invalidated = false
        const operation = this.store.runInTransaction(() => {
            const current = this.store.sessions.getSession(sessionId)
            if (!current || current.namespace !== namespace) throw new Error('Session access denied')
            const metadata = MetadataSchema.parse(current.metadata)
            const op = metadata.opencodeRewind
            const incoming = report.operation
            const keys = ['operationId', 'nativeSessionId', 'workerId', 'workerPid', 'workerStartMarker', 'requestedLocalId', 'nativeMessageId',
                'cutoffSeq', 'sourceEpoch', 'sourceMaxSeq', 'reservationVersion', 'sourceTranscriptHash'] as const
            if (!op || keys.some(key => op[key] !== incoming[key]) || metadata.opencodeSessionId !== op.nativeSessionId) throw new Error('OpenCode rewind operation mismatch')
            // Check the operation tombstone BEFORE the optimistic version/cutoff.
            // An old report after a new turn cannot truncate that turn again.
            if (op.phase === 'committed') {
                if (report.phase === 'applied' && (report.sourceHash !== op.sourceHash || report.prefixHash !== op.prefixHash)) throw new Error('Committed proof mismatch')
                return op
            }
            if (op.phase === 'rejected') return op
            if (current.metadataVersion !== expectedVersion) throw new Error('OpenCode rewind metadata version changed')
            let next: OpenCodeRewindOperation = { ...op }
            let nextMetadata = metadata
            // A reserved operation has not durably authorized native mutation.
            // Keep it rejectable when preparation failed before persistence.
            if (report.phase === 'unknown') next.phase = op.phase === 'reserved' ? 'reserved' : 'unknown'
            else if (report.phase === 'rejected') {
                if (op.phase !== 'reserved' && !(report.unchanged && op.sourceHash === report.sourceHash && op.prefixHash === report.prefixHash)) {
                    throw new Error('Native mutation cannot be rejected without recovery evidence')
                }
                next.phase = 'rejected'
            } else {
                const rows = this.store.messages.getAllMessages(sessionId)
                const hubBoundary = rows.find(m => m.localId === op.requestedLocalId && m.seq === op.cutoffSeq && m.invokedAt != null)
                if (this.store.messages.getMessageEpoch(sessionId) !== op.sourceEpoch
                    || hashOpenCodeRewindTranscript(rows) !== op.sourceTranscriptHash
                    || Math.max(0, ...rows.map(m => m.seq)) !== op.sourceMaxSeq
                    || !hubBoundary
                    || this.store.messages.getUninvokedLocalMessages(sessionId).length) throw new Error('OpenCode source transcript changed')
                if (!report.sourceHash?.match(/^[a-f0-9]{64}$/) || !report.prefixHash?.match(/^[a-f0-9]{64}$/)) throw new Error('Missing native source/prefix proof')
                if (report.phase === 'prepared') {
                    if (op.phase !== 'reserved') throw new Error('OpenCode preparation is not repeatable after mutation')
                    next = { ...op, phase: 'prepared', sourceHash: report.sourceHash, prefixHash: report.prefixHash }
                } else {
                    if (op.sourceHash !== report.sourceHash || op.prefixHash !== report.prefixHash) throw new Error('Native proof does not match the prepared operation')
                    const checkpoint = report.checkpoint
                    const source = metadata.opencodeHistoryCheckpoint
                    const boundary = source?.messageIds.indexOf(op.nativeMessageId) ?? -1
                    const expected = source?.messageIds.slice(0, boundary)
                    if (!checkpoint || boundary < 0 || checkpoint.sessionId !== op.nativeSessionId || checkpoint.localPublicationPending
                        || checkpoint.localMessageIds === undefined || JSON.stringify(checkpoint.messageIds) !== JSON.stringify(expected)
                        || JSON.stringify(checkpoint.userMessageIds) !== JSON.stringify(source!.userMessageIds.slice(0, source!.userMessageIds.indexOf(op.nativeMessageId)))) {
                        throw new Error('Retained native checkpoint does not match the requested boundary')
                    }
                    const indexes: Record<string, number> = {}
                    for (const [local, index] of Object.entries(metadata.conversationHistoryIndexes ?? {})) {
                        const target = source!.userMessageIds[index]
                        const nextIndex = checkpoint.userMessageIds.indexOf(target!)
                        if (nextIndex >= 0) indexes[local] = nextIndex
                    }
                    if (JSON.stringify(Object.entries(indexes).sort()) !== JSON.stringify(Object.entries(report.indexes ?? {}).sort())) throw new Error('Retained locator mismatch')
                    this.store.messages.truncateOpenCodeRewind(sessionId, op.cutoffSeq, hubBoundary.id)
                    next = { ...op, phase: 'committed' }
                    nextMetadata = { ...metadata, opencodeHistoryCheckpoint: checkpoint, conversationHistoryIndexes: indexes,
                        conversationHistoryPoints: Object.fromEntries(Object.keys(indexes).map(key => [key, true as const])) }
                    invalidated = true
                }
            }
            const updated = this.store.sessions.updateSessionMetadata(sessionId, { ...nextMetadata, opencodeRewind: next }, current.metadataVersion, namespace)
            if (updated.result !== 'success') throw new Error('OpenCode rewind metadata CAS failed')
            if (invalidated) {
                const todos = this.store.messages.getAllMessages(sessionId).map(m => extractTodoWriteTodosFromMessageContent(m.content)).filter(Boolean).at(-1) ?? null
                this.store.sessions.replaceSessionTodos(sessionId, todos, namespace)
                // OpenCode rewinds here rather than through
                // `truncateHubTranscriptFrom`, so it needs the same notify
                // reconcile: a rollback starts no new turn, and the refresh
                // below would otherwise restore the deleted footer's signal.
                this.reconcileNotifySignalAfterTruncate(sessionId)
            }
            return next
        })
        // Only publish after the encompassing database transaction commits.
        this.sessionCache.refreshSession(sessionId)
        if (invalidated) this.eventPublisher.emit({ type: 'messages-invalidated', sessionId, namespace, reason: 'rewind', truncateFromLocalId: operation.requestedLocalId })
        return operation
    }

    async prepareOpenCodeSessionStop(sessionId: string, pid: number, processStartMarker: string,
        preparationLease: SessionStopPreparationLease, machineId: string): Promise<'ready' | 'not_required'> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const metadata = this.sessionCache.getSession(sessionId)?.metadata
        if (metadata?.machineId !== machineId) throw new Error('Session machine does not match runner')
        if (getRewindStopPreparation(metadata?.flavor) !== 'prepare-lease') return 'not_required'
        // Only request the session RPC here. Calling archiveSession would
        // recurse into the runner's StopSession handler that is awaiting us.
        const requestPreparation = async () => this.rpcGateway.killSession(sessionId, {
            prepareOnly: true, expectedMachineId: machineId, expectedPid: pid, expectedProcessStartMarker: processStartMarker, preparationLease
        })
        let result: Awaited<ReturnType<typeof requestPreparation>>
        try {
            result = await requestPreparation()
        } catch (error) {
            // KillSession's beforeKill drain may already have completed while
            // the CLI's async cleanup closed the session socket: honor the
            // remembered drained generation for this exact target instead of
            // failing the runner's stop coordination.
            const drained = this.archiveDrainedGenerations.get(sessionId)
            if (!drained || drained.machineId !== machineId || drained.pid !== pid
                || drained.processStartMarker !== processStartMarker) throw error
            result = { pid, machineId, processStartMarker, preparationLease }
        }
        if (result.pid !== pid || result.processStartMarker !== processStartMarker || result.machineId !== machineId) {
            throw new Error('Session shutdown preparation did not confirm the target generation')
        }
        if (result.preparationLease?.id !== preparationLease.id || result.preparationLease.expiresAt !== preparationLease.expiresAt) {
            throw new Error('Session shutdown preparation did not confirm the lease')
        }
        return 'ready'
    }

    async archiveSession(sessionId: string): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const existing = this.archiveRequests.get(sessionId)
        if (existing) return existing
        const operation = this.archiveSessionOnce(sessionId)
        this.archiveRequests.set(sessionId, operation)
        try { await operation } finally {
            if (this.archiveRequests.get(sessionId) === operation) this.archiveRequests.delete(sessionId)
            this.archiveDrainedGenerations.delete(sessionId)
        }
    }

    private async archiveSessionOnce(sessionId: string): Promise<void> {
        if (this.historyActionsInFlight.has(sessionId) || this.archivedForkPending(sessionId)) {
            throw new Error('Archived fork is in progress; retry the fork to reconcile it before archiving')
        }
        this.historyActionsInFlight.add(sessionId)
        try {
            await this.archiveSessionUnlocked(sessionId)
        } finally { this.historyActionsInFlight.delete(sessionId) }
    }

    private async archiveSessionUnlocked(sessionId: string): Promise<void> {
        // Windows may need longer than the ordinary 30s RPC timeout to prove a
        // complete tree exited. All PID fallbacks share this bounded operation
        // budget; an acknowledgement timeout must never become archive success.
        const deadline = performance.now() + 90_000
        const stopRunner = async (machineId: string, id: string, processStartMarker?: string) => {
            const timeoutMs = Math.ceil(deadline - performance.now())
            if (timeoutMs <= 0) throw new ArchiveCleanupError('timeout')
            try {
                return await this.rpcGateway.stopRunnerSession(machineId, id, {
                    timeoutMs, ...(processStartMarker ? { processStartMarker } : {}),
                })
            } catch (error) {
                throw new ArchiveCleanupError(error instanceof RunnerStopRpcError && error.timedOut ? 'timeout' : 'unavailable', error)
            }
        }
        // tiann/hapi#916 / #1910: KillSession is a session-socket RPC. A missing
        // target does not prove the runner child is dead (stale registration,
        // mid-reconnect, id rotation on resume). Always fall through to the
        // machine-level StopSession RPC when we know a machineId, and refuse
        // to archive while the runner reports still_alive / unknown.
        let cliUnreachable = false
        let killPid: number | undefined
        let killProcessStartMarker: string | undefined
        try {
            const killResult = (await this.rpcGateway.killSession(sessionId)) ?? {}
            killPid = killResult.pid
            killProcessStartMarker = killResult.processStartMarker
        } catch (error) {
            if (error instanceof RpcTargetMissingError) {
                cliUnreachable = true
            } else {
                throw error
            }
        }

        const sessionMeta = this.sessionCache.getSession(sessionId)?.metadata
        const machineId = sessionMeta?.codexResumePending?.machineId ?? sessionMeta?.machineId
        // Remember the drained generation so a concurrent prepare-stop can
        // still be honored after the CLI's cleanup disconnects the socket.
        if (machineId && typeof killPid === 'number' && killPid > 0
            && typeof killProcessStartMarker === 'string' && killProcessStartMarker.length > 0) {
            this.archiveDrainedGenerations.set(sessionId, { machineId, pid: killPid, processStartMarker: killProcessStartMarker })
        }
        const runnerSpawned = Boolean(sessionMeta?.codexResumePending) || sessionMeta?.startedBy === 'runner'
            || sessionMeta?.startedFromRunner === true
        if (machineId && runnerSpawned) {
            // Missing Runner acknowledgement leaves cleanup unconfirmed.
            let status = await stopRunner(machineId, sessionId)
            // KillSession acknowledges before cleanupAndExit finishes, and socket
            // loss is not exit proof. When the runner cannot find the HAPI id,
            // confirm the KillSession-reported OS pid + start marker.
            const killPidConfirmable = (
                typeof killPid === 'number'
                && killPid > 0
                && typeof killProcessStartMarker === 'string'
                && killProcessStartMarker.length > 0
            )
            if (status === 'unknown' && killPidConfirmable) {
                status = await stopRunner(machineId, `PID-${killPid}`, killProcessStartMarker)
            }
            // Estate dogfood (#1911 / Peer #1820): KillSession often supplies no
            // pid+marker when the CLI socket is already gone. If session-id stop
            // is unknown, ask the runner about metadata.hostPid as a tombstone —
            // without a start marker the runner returns already_gone only when
            // the OS pid is dead (alive → unknown; never tree-kills). Refuse
            // still_alive / unknown on that confirm.
            if (status === 'unknown' && !killPidConfirmable) {
                const hostPid = sessionMeta?.hostPid
                if (typeof hostPid === 'number' && hostPid > 0) {
                    status = await stopRunner(machineId, `PID-${hostPid}`)
                }
            }
            // Ambiguous machine-spawn keep-stub: startedBy=runner, no hostPid, still
            // tagged machine-spawn:<id>. StopSession returns unknown forever (nothing
            // tracked). There is no OS child to confirm — allow hub archive so the
            // ghost is not permanent while the runner is online (#1911 Opus Major).
            // A late-booting child that later hits reopen must not resurrect: CLI
            // bootstrapExistingSession refuses archived rows (#1911 cold-read M1).
            if (status === 'unknown') {
                const stored = this.store.sessions.getSession(sessionId)
                if (
                    stored
                    && isMachineSpawnPreallocatedStub(stored)
                    && !sessionMeta?.codexResumePending
                    && !(typeof sessionMeta?.hostPid === 'number' && sessionMeta.hostPid > 0)
                ) {
                    status = 'already_gone'
                }
            }
            if (status === 'still_alive' || status === 'unknown') {
                throw new ArchiveCleanupError('unconfirmed')
            }
        } else if (machineId && !runnerSpawned) {
            // Terminal / non-runner sessions: KillSession is the primary stop.
            // Best-effort machine StopSession when a runner is connected; do not
            // refuse archive when no runner exists (#1911 bot Major).
            try {
                await this.rpcGateway.stopRunnerSession(machineId, sessionId)
            } catch {
                // ignore — terminal archive proceeds after KillSession
            }
        }

        // KillSession cleanup writes archive metadata asynchronously; StopSession
        // may terminate the CLI mid-flush. If the row is still not archived,
        // hub-author the metadata so we do not leave lifecycleState=running.
        const lifecycleState = this.sessionCache.getSession(sessionId)?.metadata?.lifecycleState
        if (lifecycleState !== 'archived') {
            this.sessionCache.markSessionArchivedFromHub(
                sessionId,
                cliUnreachable
                    ? 'Archived from hub (CLI unreachable)'
                    : 'Archived from hub (CLI stopped before archive metadata)'
            )
            this.emitCliSessionMetadataUpdate(sessionId)
        }
        this.releaseSessionEnumerations(sessionId)
        this.handleSessionEnd({ sid: sessionId, time: Date.now() })
        // An archived session never runs again: for receipts this is the same as deleted.
        this.receiptService?.forgetSession(sessionId)
        const archivedSession = this.sessionCache.getSession(sessionId)
        if (archivedSession?.metadata?.codexResumePending) this.writeCodexResumePending(sessionId, archivedSession.namespace, undefined)
    }

    /**
     * Broadcast versioned session metadata to CLI sockets in `session:<id>`.
     * Mirrors the shape used by update-metadata handlers so ApiSessionClient
     * applies the same hub-archived detection path.
     */
    private emitCliSessionMetadataUpdate(sessionId: string): void {
        const session = this.sessionCache.getSession(sessionId)
        if (!session?.metadata) return
        if (typeof this.io.of !== 'function') return
        const update = {
            id: randomUUID(),
            seq: Date.now(),
            createdAt: Date.now(),
            body: {
                t: 'update-session' as const,
                sid: sessionId,
                metadata: { version: session.metadataVersion, value: session.metadata },
                agentState: null as null
            }
        }
        this.io.of('/cli').to(`session:${sessionId}`).emit('update', update)
    }

    /**
     * Apply the post-migration metadata flip in hapi.db:
     *   - metadata.cursorSessionProtocol = 'acp'
     *   - session.model = lastUsedModel (if provided)
     *
     * Returns 'success' on a clean write, 'version-mismatch' if the metadata
     * version moved underneath us (caller retries) or 'not-found' if the row
     * is gone.
     *
     * Used by CursorLegacyMigrator after the on-disk transplant + verify
     * succeeds. Kept on the engine (not on the migrator) so that all hapi.db
     * writes funnel through the existing cache-refresh path.
     */
    flipCursorSessionProtocolToAcp(
        sessionId: string,
        namespace: string,
        lastUsedModel: string | null
    ): { result: 'success' | 'version-mismatch' | 'not-found' | 'session-active' } {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) {
                return { result: 'not-found' }
            }
            // Combined SSE-event payload contract (UX A++): clear the
            // `cursorMigrationState='in_progress'` flag in the SAME metadata
            // write that flips `cursorSessionProtocol` to 'acp'. The web
            // banner keys off `cursorMigrationState`, so a single SSE
            // session-updated event swaps both atomically — banner gone,
            // protocol flipped — preventing a flicker window where the
            // banner has already disappeared but the chat hasn't re-rendered
            // to the ACP transport yet.
            const carriedMigrationState = latest.metadata.cursorMigrationState
            // Atomic active-check inside the same synchronous flip op so
            // that a resume cannot land between the migrator's recheck
            // and the actual DB update. Bun is single-threaded — once
            // we've read `latest` and the row is inactive, no other JS
            // can mutate active=true until this method returns. Codex
            // review #34 P1 v2: the migrator's recheck is best-effort;
            // this is the authoritative gate.
            //
            // Codex review #34 P2 v5: only block on `active === true`,
            // NOT on lifecycleState === 'running'. After a force-archive
            // flow archiveSession() synchronously sets active=false but
            // the cleanup metadata write that flips lifecycleState
            // 'running' → 'archived' may still be in-flight, and that
            // is OUR archive completing, not a resume race. The active
            // flag is the authoritative live-runner signal.
            if (latest.active === true) {
                return { result: 'session-active' }
            }
            // Codex review #34 P2 v7: ALSO clear a stale lifecycleState
            // value if it still says 'running'. The migrator now skips
            // archiveSession() for stale-running rows (active=false but
            // lifecycle=running with --force-archive-running) because
            // there's no live runner to archive. Without this fixup,
            // successfully migrated stale rows would retain lifecycle=
            // running forever and any downstream code that filters by
            // lifecycleState (not the cache active flag) would keep
            // treating archived ACP sessions as live.
            // tiann/hapi#1820: 'idle' is the same stale-live case as 'running'
            // once the row is inactive, so clear it the same way.
            const oldLifecycle = typeof latest.metadata.lifecycleState === 'string' ? latest.metadata.lifecycleState : undefined
            const nextMetadata: typeof latest.metadata = {
                ...latest.metadata,
                cursorSessionProtocol: 'acp' as const,
                ...(isLiveLifecycleState(oldLifecycle) ? { lifecycleState: 'archived' as const } : {})
            }
            // Drop the migration-in-progress flag in the same write (see
            // header comment). Safe whether or not it was set.
            if (carriedMigrationState !== undefined) {
                delete nextMetadata.cursorMigrationState
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            if (result.result !== 'success') {
                return { result: 'not-found' }
            }
            this.sessionCache.refreshSession(sessionId)
            if (lastUsedModel && lastUsedModel.trim().length > 0) {
                this.store.sessions.setSessionModel(sessionId, lastUsedModel.trim(), namespace, { touchUpdatedAt: false })
                this.sessionCache.refreshSession(sessionId)
            }
            return { result: 'success' }
        }
        return { result: 'version-mismatch' }
    }

    /**
     * Migrate a single legacy cursor session to ACP. Hub-side; runs on the
     * operator's machine (the hub host); see tiann/hapi#824 design.
     * Returns a structured outcome (ok or refusal); does not throw.
     */
    async migrateLegacyCursorSession(
        sessionId: string,
        namespace: string,
        request: CursorMigrateToAcpRequest
    ): Promise<CursorMigrateOutcome> {
        const session = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            ?? this.sessionCache.refreshSession(sessionId)
        if (!session) {
            return { ok: false, sessionId, reason: 'internal_error', message: 'session not found in namespace', durationMs: 0 }
        }
        const migrator = this.buildMigratorForRequest(request)
        return migrator.migrateOne(session, {
            keepSource: request.keepSource,
            forceArchiveRunning: request.forceArchiveRunning,
            skipVerify: request.skipVerify
        })
    }

    private buildMigratorForRequest(_request: CursorMigrateToAcpRequest): CursorLegacyMigrator {
        const migratorOpts: CursorLegacyMigratorOptions = {}
        return new CursorLegacyMigrator(migratorOpts, {
            archiveSession: async (sessionId) => {
                await this.archiveSession(sessionId)
            },
            // NOTE: no awaitSessionInactive injection — handleSessionEnd()
            // synchronously sets cache.active=false inside archiveSession,
            // so any cache-based poll would return immediately and provide
            // false reassurance. The migrator now relies on
            // awaitLockRelease's minimum-dwell + SQLite busy-probe +
            // size-stability combination instead. Codex review #34 P1 v3.
            getCurrentSession: (sessionId, namespace) => {
                const s = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                if (!s) return null
                return {
                    active: s.active === true,
                    lifecycleState: typeof s.metadata?.lifecycleState === 'string' ? s.metadata.lifecycleState : undefined,
                    cursorSessionProtocol: typeof s.metadata?.cursorSessionProtocol === 'string' ? s.metadata.cursorSessionProtocol : undefined
                }
            },
            updateSessionAfterMigrate: (sessionId, namespace, lastUsedModel) => {
                const result = this.flipCursorSessionProtocolToAcp(sessionId, namespace, lastUsedModel)
                if (result.result === 'success') return { ok: true }
                if (result.result === 'session-active') return { ok: false, reason: 'session_active' as const }
                return { ok: false, reason: 'version_mismatch_or_missing' as const }
            },
            // tiann/hapi#872: size sanity check needs to compare HAPI's known
            // message history against the candidate legacy store's blob
            // count. The store-handle stays on the engine; we only thread
            // the count through so the migrator stays free of a direct
            // hub.Store dependency.
            getHapiMessageCount: (sessionId, _namespace) => {
                try {
                    return this.store.messages.countMessages(sessionId)
                } catch (err) {
                    // tiann/hapi#873 cold review: a silent 0 here trips
                    // the migrator's "skip sanity" branch and chronically
                    // disables the floor. Warn so a broken countMessages
                    // (lock contention pattern, schema drift) is visible
                    // in journalctl.
                    console.warn('[auto-migrate] countMessages threw; size sanity skipped', {
                        sessionId,
                        err: err instanceof Error ? err.message : String(err)
                    })
                    return 0
                }
            }
        })
    }

    private async validateSharedChild(source: Session, id: string, nativeId?: string): Promise<Session | null> {
        if (!source.metadata?.capabilities?.concurrentClients || id === source.id) return null
        const deadline = Date.now() + 5_000
        do {
            const child = this.sessionCache.refreshSession(id)
            if (child && child.namespace === source.namespace
                && child.metadata?.machineId === source.metadata.machineId
                && child.metadata?.hostPid === source.metadata.hostPid
                && child.metadata?.capabilities?.concurrentClients
                && child.metadata.codexSessionId && (!nativeId || child.metadata.codexSessionId === nativeId)) return child
            await new Promise(resolve => setTimeout(resolve, 50))
        } while (Date.now() < deadline)
        return null
    }

    async clearConversation(sessionId: string, namespace: string): Promise<{ sessionId: string }> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok || !access.session.active || !access.session.metadata?.capabilities?.concurrentClients) {
            throw new Error('Clear requires an active shared session')
        }
        const result = await this.rpcGateway.clearConversation(access.sessionId)
        const child = await this.validateSharedChild(access.session, result.sessionId)
        if (!child) throw new Error('Invalid shared-runtime clear binding')
        // No superseded-session redirect: only the initiating client navigates.
        return { sessionId: child.id }
    }

    async implementCodexPlan(sessionId: string, namespace: string, planId: string): Promise<ImplementCodexPlanResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok || !access.session.active || access.session.metadata?.flavor !== 'codex'
            || !access.session.metadata.capabilities?.concurrentClients) {
            return { ok: false, code: 'unavailable', error: 'Plan implementation requires an active shared Codex session' }
        }
        // CLI validates native history and deduplicates already accepted actions.
        // A stale Hub plan id must not prevent a safe retry of a lost RPC reply.
        return await this.rpcGateway.implementCodexPlan(access.sessionId, planId)
    }

    async switchSession(sessionId: string, to: 'remote' | 'local'): Promise<void> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        if (this.getSession(sessionId)?.metadata?.capabilities?.concurrentClients) throw new Error('control_mode_not_applicable')
        if (this.historyActionsInFlight.has(sessionId)) {
            throw new Error('Conversation history action already in progress')
        }
        await this.rpcGateway.switchSession(sessionId, to)
    }

    async renameSession(sessionId: string, name: string | undefined, titleLocked?: boolean): Promise<void> {
        await this.sessionCache.renameSession(sessionId, name, titleLocked)
    }

    async setSessionExternalRefs(sessionId: string, externalRefs: ExternalRef[]): Promise<void> {
        await this.sessionCache.setSessionExternalRefs(sessionId, externalRefs)
    }

    async mutateSessionExternalRefs(
        sessionId: string,
        mutate: (current: ExternalRef[]) => ExternalRef[]
    ): Promise<ExternalRef[]> {
        return await this.sessionCache.mutateSessionExternalRefs(sessionId, mutate)
    }

    /** Whether a translation provider is configured (drives the web toggle's visibility). */
    isInputTranslationAvailable(): boolean {
        return this.inputTranslationService.available
    }

    async setSessionTranslateInput(sessionId: string, enabled: boolean): Promise<void> {
        if (enabled && !this.inputTranslationService.available) {
            throw new Error('Input translation is not configured on this hub')
        }
        await this.sessionCache.setSessionTranslateInput(sessionId, enabled)
    }

    async suggestSessionTitle(sessionId: string): Promise<string> {
        return await this.titleSuggestionService.suggestTitle(sessionId)
    }

    async updateSessionSummary(sessionId: string, text: string, titleLocked?: boolean): Promise<void> {
        await this.sessionCache.updateSessionSummary(sessionId, text, titleLocked)
    }

    async acknowledgeModelError(sessionId: string, eventId: string): Promise<void> {
        await this.sessionCache.acknowledgeModelError(sessionId, eventId)
    }

    async markModelErrorNotified(sessionId: string, eventId: string): Promise<void> {
        await this.sessionCache.markModelErrorNotified(sessionId, eventId)
    }

    async bridgeModelError(sessionId: string, eventId: string): Promise<{ ok: boolean; reason?: string }> {
        const session = this.sessionCache.refreshSession(sessionId)
            ?? this.sessionCache.getSession(sessionId)
        if (!session) {
            throw new Error('Session not found')
        }

        const err = session.metadata?.lastModelError
        if (!err) {
            throw new Error('No model error to bridge')
        }
        if (err.eventId !== eventId) {
            throw new Error('Model error changed; refresh before bridging.')
        }
        if (!err.transient) {
            throw new Error('Model error is not transient')
        }
        if (err.bridgedForEventId === err.eventId) {
            throw new Error('Model error was already bridged')
        }
        if (err.retriedAndFailed) {
            throw new Error('Bridge already failed for this error')
        }
        if (err.supersededByUserTurn) {
            throw new Error('Model error was superseded by a newer turn')
        }
        if (err.bridgeable === false) {
            throw new Error('Model error is not bridgeable')
        }

        // Do not mark bridgedForEventId here — CLI persists recovery only after
        // the bridge prompt actually succeeds.
        return await this.rpcGateway.bridgeModelError(sessionId, {
            eventId: err.eventId,
            atTs: err.atTs,
            kind: err.kind,
            rawSnippet: err.rawSnippet,
            lastUserMessage: err.lastUserMessage,
            priorAssistantClaimsDone: err.priorAssistantClaimsDone,
            transient: err.transient,
            bridgedForEventId: err.bridgedForEventId,
            retriedAndFailed: err.retriedAndFailed,
            supersededByUserTurn: err.supersededByUserTurn,
            bridgeable: err.bridgeable
        })
    }

    /**
     * Resolves the archived-fork reservation state relevant to deleting
     * `sessionId`, shared by both `assertSessionDeletable` (so every caller
     * of the preflight - including duplicate consolidation in
     * codexExtras.ts - gets the same protection) and `deleteSession` itself
     * (which additionally needs it to cascade-delete and clear the
     * reservation).
     */
    private archivedForkDeletionState(sessionId: string): {
        confirmedRejectedOwner: string | undefined
        verifiedDanglingChild: Session | undefined
        blockedChild: Session | undefined
    } {
        const source = this.sessionCache.getSession(sessionId)
        const confirmedRejectedOwner = this.archivedForkConfirmedRejectedOwner(sessionId)
        // Deleting the SOURCE of a confirmed-rejected reservation must also
        // discard its provisional child - otherwise the child survives with
        // a forkedFrom reference to a session that no longer exists, visible
        // in the session list with nothing pointing back at it. Resolve the
        // child within the source's own namespace, and only once its OWN
        // persisted metadata confirms the relationship back - codexArchivedFork
        // is now hub-owned (CLI metadata writes can't forge it), but this
        // mutual check is cheap insurance against ever cascading into a
        // session this reservation doesn't actually own.
        const danglingChildId = confirmedRejectedOwner === sessionId && source
            ? source.metadata?.codexArchivedFork?.childSessionId
            : undefined
        const danglingChild = danglingChildId && source
            ? this.sessionCache.getSessionByNamespace(danglingChildId, source.namespace)
            : undefined
        const verifiedDanglingChild = danglingChild?.metadata?.forkedFrom === sessionId ? danglingChild : undefined
        // Check the CHILD's own deletion constraints before touching
        // anything, regardless of which row this call is actually deleting:
        // deleting the source cascades into the child (verifiedDanglingChild
        // above), but deleting the child directly reaches this same
        // reservation from the other side - sessionId itself is the blocked
        // row then, and confirmedRejectedOwner (already mutually verified by
        // archivedForkConfirmedRejectedOwner) is the SOURCE whose reservation
        // is about to be cleared. Either direction, clearing the reservation
        // first cannot be undone if the child then turns out to be blocked
        // (e.g. an attached job), which would leave it permanently orphaned
        // with no reservation left to retry or reconcile through.
        const blockedChild = verifiedDanglingChild
            ?? (confirmedRejectedOwner && confirmedRejectedOwner !== sessionId ? source : undefined)
        return { confirmedRejectedOwner, verifiedDanglingChild, blockedChild }
    }

    /** Throws if a pending operation makes `deleteSession` refuse this session. */
    assertSessionDeletable(sessionId: string): void {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        if (this.sessionCache.getSession(sessionId)?.metadata?.codexResumePending) throw new Error('Codex resume startup is unconfirmed; archive to confirm termination before deleting')
        if (this.historyActionsInFlight.has(sessionId)) throw new Error('Archived fork is pending; reconcile it before deleting the source')
        // A confirmed pre-exec rejection is not an uncertain outcome - it is
        // safe to let the user discard it rather than block deletion forever
        // on a reservation that can never succeed (e.g. an unrestorable
        // workspace).
        if (this.archivedForkPending(sessionId) && !this.archivedForkConfirmedRejectedOwner(sessionId)) {
            throw new Error('Archived fork is pending; reconcile it before deleting the source')
        }
        // Shared with deleteSession so every caller of this preflight -
        // including duplicate consolidation, which mutates sessions before
        // its own later deleteSession call - rejects up front instead of
        // mutating first and only discovering the block afterward.
        const { blockedChild } = this.archivedForkDeletionState(sessionId)
        if (blockedChild?.active || (blockedChild && this.getPrimaryAttachedJob(blockedChild.id))) {
            throw new Error('Archived fork is pending; the provisional child cannot be deleted yet - complete or clear its attached job first')
        }
    }

    async deleteSession(sessionId: string): Promise<void> {
        this.assertSessionDeletable(sessionId)
        const { confirmedRejectedOwner, verifiedDanglingChild } = this.archivedForkDeletionState(sessionId)
        if (confirmedRejectedOwner) {
            try {
                const owner = this.sessionCache.getSession(confirmedRejectedOwner)
                if (owner) this.setArchivedForkAttempt(confirmedRejectedOwner, owner.namespace, undefined, true)
            } catch {
                // Best-effort discard - the delete below is the primary action.
            }
        }
        await this.sessionCache.deleteSession(sessionId)
        this.titleTurnCompletedIds.delete(sessionId)
        this.automaticTitleSuggestionService.forgetSession(sessionId)
        this.releaseSessionEnumerations(sessionId)
        this.receiptService?.forgetSession(sessionId)
        if (verifiedDanglingChild) {
            try {
                await this.sessionCache.deleteSession(verifiedDanglingChild.id)
                this.titleTurnCompletedIds.delete(verifiedDanglingChild.id)
                this.automaticTitleSuggestionService.forgetSession(verifiedDanglingChild.id)
                this.releaseSessionEnumerations(verifiedDanglingChild.id)
                this.receiptService?.forgetSession(verifiedDanglingChild.id)
            } catch {
                // Best-effort - the source is already gone, which is the
                // primary action the caller requested.
            }
        }
    }

    async applySessionConfig(
        sessionId: string,
        config: {
            permissionMode?: PermissionMode
            model?: { provider: string; modelId: string } | string | null
            modelReasoningEffort?: string | null
            effort?: string | null
            serviceTier?: string | null
            collaborationMode?: CodexCollaborationMode
            copilotAgentMode?: CopilotAgentMode
            autoBridgeTransientModelErrors?: boolean
        }
    ): Promise<void> {
        const session = this.sessionCache.getSession(sessionId)
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        if (!session?.active) {
            // For inactive sessions, update the in-memory cache directly without
            // an RPC call — the CLI is not running yet. The updated value will be
            // passed to the spawned process when the session is resumed.
            this.sessionCache.applySessionConfig(sessionId, config)
            return
        }

        const result = await this.rpcGateway.requestSessionConfig(sessionId, config) as Record<string, unknown>
        if (!result || typeof result !== 'object') {
            throw new Error('Invalid response from session config RPC')
        }
        const obj = result as {
            error?: string
            applied?: {
                permissionMode?: Session['permissionMode']
                model?: Session['model']
                modelReasoningEffort?: Session['modelReasoningEffort']
                effort?: Session['effort']
                serviceTier?: Session['serviceTier']
                collaborationMode?: Session['collaborationMode']
                copilotAgentMode?: Session['copilotAgentMode']
            }
        }
        if (typeof obj.error === 'string' && obj.error.trim().length > 0) {
            throw new Error(obj.error)
        }
        const applied = obj.applied
        if (!applied || typeof applied !== 'object') {
            throw new Error(`Missing applied session config, got: ${JSON.stringify(result)}`)
        }

        const requestedKeys = Object.keys(config) as Array<keyof typeof config>
        for (const key of requestedKeys) {
            if (!(key in applied)) {
                throw new Error(`Session did not apply ${key}`)
            }
        }

        this.sessionCache.applySessionConfig(sessionId, applied)
    }

    async spawnSession(
        machineId: string,
        directory: string,
        agent: AgentFlavor = 'claude',
        model?: string,
        modelReasoningEffort?: string,
        yolo?: boolean,
        sessionType?: 'simple' | 'worktree',
        worktreeName?: string,
        resumeSessionId?: string,
        effort?: string,
        permissionMode?: PermissionMode,
        serviceTier?: string,
        existingSessionId?: string,
        collaborationMode?: CodexCollaborationMode,
        copilotAgentMode?: CopilotAgentMode,
        startingMode?: 'remote' | 'pty',
        // Required for fresh machine spawns so the runner stamps the HAPI id on
        // argv before the first webhook (#1911 Major: unreapable window).
        namespace?: string,
        /** Claude: resume the spawned child truncated to this entry uuid. */
        resumeSessionAt?: string,
        /** Leader of the group the new session joins (spawn_peer). */
        groupLeaderId?: string
    ): ReturnType<RpcGateway['spawnSession']> {
        // Fresh machine spawns historically omitted existingSessionId, so
        // buildCliArgs could not stamp --hapi-session-id / --existing-session-id.
        // A runner restart before the first webhook then left no persisted PID
        // map and no argv id — StopSession returned unknown. Preallocate the
        // hub row (same pattern as fork / OpenCode clear) and pass that id.
        let allocatedSessionId = existingSessionId
        let preallocated = false
        if (!allocatedSessionId && namespace) {
            const machine = this.getMachineByNamespace(machineId, namespace)
                ?? this.getMachine(machineId)
            allocatedSessionId = randomUUID()
            this.sessionCache.getOrCreateSession(
                `machine-spawn:${allocatedSessionId}`,
                {
                    path: directory,
                    host: machine?.metadata?.host ?? 'unknown',
                    flavor: agent,
                    machineId,
                    startedBy: 'runner',
                    startedFromRunner: true,
                    ...(groupLeaderId ? { groupLeaderId } : {}),
                },
                null,
                namespace,
                model,
                effort,
                modelReasoningEffort,
                allocatedSessionId
            )
            preallocated = true
        }

        let result: Awaited<ReturnType<RpcGateway['spawnSession']>>
        try {
            result = await this.rpcGateway.spawnSession(
                machineId,
                directory,
                agent,
                model,
                modelReasoningEffort,
                yolo,
                sessionType,
                worktreeName,
                resumeSessionId,
                effort,
                permissionMode,
                serviceTier,
                // Fresh prealloc stubs must not go down reopen (--existing-session-id):
                // Codex would demand a thread binding that does not exist yet (#1911).
                preallocated ? undefined : allocatedSessionId,
                collaborationMode,
                copilotAgentMode,
                startingMode,
                undefined,
                preallocated ? allocatedSessionId : undefined,
                resumeSessionAt
            )
        } catch (error) {
            // Ambiguous post-dispatch failure — keep the stub (child may exist).
            if (preallocated && allocatedSessionId) {
                return {
                    type: 'error',
                    message: error instanceof Error ? error.message : String(error),
                }
            }
            throw error
        }

        if (result.type !== 'success' && preallocated && allocatedSessionId) {
            const deleteStubIfStillPrealloc = async (): Promise<void> => {
                try {
                    // Session wire type has no tag — read the store row for stub check.
                    const stored = this.store.sessions.getSession(allocatedSessionId!)
                    if (!stored || !isMachineSpawnPreallocatedStub(stored)) return
                    const row = this.sessionCache.refreshSession(allocatedSessionId!)
                    if (!row) return
                    if (row.active) {
                        this.handleSessionEnd({ sid: allocatedSessionId!, time: Date.now(), reason: 'error' })
                    }
                    await this.deleteSession(allocatedSessionId!)
                } catch {
                    // Leave the stub visible rather than claiming cleanup succeeded.
                }
            }

            // Pre-exec rejection: runner never started an OS child — safe to delete.
            if (result.childStarted === false) {
                await deleteStubIfStillPrealloc()
                return result
            }

            // Ambiguous (RPC timeout, post-exec failure, etc.): keep the stub.
            // Do NOT call stopRunnerSession — that would kill a healthy late-booting
            // CLI — and do NOT deleteSession (ON DELETE CASCADE wipes transcript).
            // Matches the throw-path keep-stub policy above (#1911 Critical).
            // Archive of these stubs is allowed via isMachineSpawnPreallocatedStub
            // hatch in archiveSession (no hostPid → no process to confirm).
            return result
        }

        // Runner must bind the preallocated id — a divergent success id leaves
        // the stub as a silent ghost (#1911 Opus robustness note).
        if (
            result.type === 'success'
            && preallocated
            && allocatedSessionId
            && result.sessionId !== allocatedSessionId
        ) {
            console.warn(
                `[spawn] runner reported sessionId ${result.sessionId} but prealloc was ${allocatedSessionId}; treating as error and keeping stub`
            )
            return {
                type: 'error',
                message: `Runner reported unexpected session id ${result.sessionId} (expected ${allocatedSessionId})`,
            }
        }

        return result
    }

    /**
     * Spawn a fresh OpenCode HAPI session from a source that its own CLI has
     * already archived with the `cleared` lifecycle. Deliberately accepts only
     * that post-cleanup state: a target must never become active while the
     * source still owns an in-flight OpenCode turn or native compaction.
     */
    async clearOpenCodeSession(sessionId: string, namespace: string): Promise<ClearOpencodeSessionResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const clearTailKey = `${namespace}:${sessionId}`
        const existing = this.opencodeClearTails.get(clearTailKey)
        if (existing) {
            return await existing
        }

        const task = this.clearOpenCodeSessionOnce(sessionId, namespace)
        this.opencodeClearTails.set(clearTailKey, task)
        try {
            return await task
        } finally {
            if (this.opencodeClearTails.get(clearTailKey) === task) {
                this.opencodeClearTails.delete(clearTailKey)
            }
        }
    }

    reserveOpenCodeClearSession(sessionId: string, namespace: string): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return { type: 'error', message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        }
        const source = access.session
        const metadata = source.metadata
        if (!source.active || metadata?.flavor !== 'opencode' || metadata.startedBy !== 'runner' || !metadata.machineId || !metadata.path) {
            return { type: 'error', message: 'Session is not an active runner-backed OpenCode session', code: 'clear_unavailable' }
        }
        const existing = metadata.opencodeClearOperation
        const operation = !existing || existing.state === 'aborted'
            ? { replacementSessionId: randomUUID(), state: 'reserved' as const, updatedAt: Date.now() }
            : existing
        if (operation !== existing && !this.persistClearOperation(sessionId, namespace, operation)) {
            return { type: 'error', message: 'Could not persist the OpenCode clear reservation', code: 'replacement_link_failed' }
        }
        const replacementMetadata = { ...metadata }
        delete replacementMetadata.opencodeSessionId
        delete replacementMetadata.supersededBySessionId
        delete replacementMetadata.opencodeClearOperation
        delete replacementMetadata.lifecycleState
        delete replacementMetadata.lifecycleStateSince
        delete replacementMetadata.archivedBy
        delete replacementMetadata.archiveReason
        replacementMetadata.startedFromRunner = true
        replacementMetadata.startedBy = 'runner'
        this.getOrCreateSession(`opencode-clear-replacement:${operation.replacementSessionId}`, replacementMetadata, null, namespace,
            source.model ?? undefined, source.effort ?? undefined, source.modelReasoningEffort ?? undefined, operation.replacementSessionId)
        return { type: 'success', sessionId: operation.replacementSessionId }
    }

    abortOpenCodeClearSession(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        expectedState: 'reserved' | 'abort-needed' = 'reserved',
        requireInactive: boolean = false
    ): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) return { type: 'error', message: 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        const operation = access.session.metadata?.opencodeClearOperation
        if (!operation) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.state === 'aborted') {
            if (replacementSessionId !== operation.replacementSessionId) {
                return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
            }
            this.sessionCache.refreshConversationContent(operation.replacementSessionId)
            return { type: 'success', sessionId }
        }
        const required = { replacementSessionId, state: expectedState, requireInactive }
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) break
            const current = latest.metadata.opencodeClearOperation
            if (!current) break
            if (current.replacementSessionId === required.replacementSessionId && current.state === 'aborted') {
                this.sessionCache.refreshConversationContent(current.replacementSessionId)
                return { type: 'success', sessionId }
            }
            if ((required.requireInactive && latest.active)
                || current.replacementSessionId !== required.replacementSessionId
                || current.state !== required.state) break
            const result = this.store.abortOpenCodeClearOperation(sessionId, current.replacementSessionId, {
                ...latest.metadata,
                opencodeClearOperation: { ...current, state: 'aborted', updatedAt: Date.now(), error: undefined }
            }, latest.metadataVersion, namespace, required)
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                this.sessionCache.refreshConversationContent(current.replacementSessionId)
                return { type: 'success', sessionId }
            }
            if (result.result !== 'version-mismatch') break
            this.sessionCache.refreshSession(sessionId)
        }
        return { type: 'error', message: 'Could not abort clear reservation', code: 'replacement_link_failed' }
    }

    confirmOpenCodeClearCleanup(sessionId: string, namespace: string, replacementSessionId: string): ClearOpencodeSessionResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) return { type: 'error', message: 'Session not found', code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found' }
        const operation = access.session.metadata?.opencodeClearOperation
        if (!operation) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.state === 'cleanup-confirmed' && operation.replacementSessionId === replacementSessionId) {
            return { type: 'success', sessionId: operation.replacementSessionId }
        }
        if (operation.state !== 'reserved') return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (operation.replacementSessionId !== replacementSessionId) return { type: 'error', message: 'Clear reservation not found', code: 'clear_unavailable' }
        if (!this.transitionClearOperation(sessionId, namespace, operation, 'cleanup-confirmed')) {
            return { type: 'error', message: 'Could not confirm native cleanup', code: 'replacement_link_failed' }
        }
        return { type: 'success', sessionId: operation.replacementSessionId }
    }

    private async clearOpenCodeSessionOnce(sessionId: string, namespace: string): Promise<ClearOpencodeSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        const source = access.session
        const metadata = source.metadata
        if (source.active
            || metadata?.flavor !== 'opencode'
            || metadata.lifecycleState !== 'archived'
            || metadata.archiveReason !== 'Cleared by /clear') {
            return {
                type: 'error',
                message: 'Session must be an archived OpenCode clear source',
                code: 'clear_unavailable'
            }
        }

        // A completed first request is the durable idempotency record used by
        // reconnecting/retrying CLI processes after their source socket closed.
        if (metadata.supersededBySessionId) {
            return { type: 'success', sessionId: metadata.supersededBySessionId }
        }

        if (!metadata.machineId || !metadata.path) {
            return {
                type: 'error',
                message: 'OpenCode clear source is missing machine or directory metadata',
                code: 'clear_unavailable'
            }
        }
        // The source metadata is client-controlled, so validate the recorded
        // machine through the namespace-scoped cache before any persistent or
        // runner-facing action.
        if (!this.getMachineByNamespace(metadata.machineId, namespace)) {
            return {
                type: 'error',
                message: 'OpenCode clear source machine is unavailable in this namespace',
                code: 'clear_unavailable'
            }
        }

        // Persist the replacement identity *before* asking a runner to create
        // a process. A retry after a lost RPC response therefore uses this same
        // HAPI id rather than accidentally spawning a second fresh session.
        let operation = metadata.opencodeClearOperation
        if (!operation) {
            operation = {
                replacementSessionId: randomUUID(),
                state: 'pending' as const,
                updatedAt: Date.now()
            }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return {
                    type: 'error',
                    message: 'Could not persist the OpenCode clear replacement operation',
                    code: 'replacement_link_failed'
                }
            }
        } else if (operation.state === 'failed') {
            // A fresh attempt's outcome is uncertain again until proven
            // otherwise - carrying workspaceMissing forward would make the
            // reconciliation sweep skip this retry too.
            operation = { ...operation, state: 'pending', updatedAt: Date.now(), error: undefined, workspaceMissing: undefined }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return {
                    type: 'error',
                    message: 'Could not resume the OpenCode clear replacement operation',
                    code: 'replacement_link_failed'
                }
            }
        }

        if (operation.state === 'reserved') {
            return { type: 'error', message: 'Native OpenCode cleanup is not confirmed', code: 'clear_unavailable' }
        }
        if (operation.state === 'cleanup-confirmed') {
            operation = { ...operation, state: 'finalizing', updatedAt: Date.now() }
            if (!this.persistClearOperation(sessionId, namespace, operation)) {
                return { type: 'error', message: 'Could not finalize the OpenCode clear reservation', code: 'replacement_link_failed' }
            }
        }

        const replacementMetadata = { ...metadata }
        delete replacementMetadata.opencodeSessionId
        delete replacementMetadata.supersededBySessionId
        delete replacementMetadata.opencodeClearOperation
        delete replacementMetadata.lifecycleState
        delete replacementMetadata.lifecycleStateSince
        delete replacementMetadata.archivedBy
        delete replacementMetadata.archiveReason
        replacementMetadata.startedFromRunner = true
        replacementMetadata.startedBy = 'runner'

        // bootstrapExistingSession requires an existing row. The stable id lets
        // a runner coalesce retries only while its spawned child remains alive;
        // replacement.active is the durable cross-runner reconciliation signal.
        const replacement = this.getOrCreateSession(
            `opencode-clear-replacement:${operation.replacementSessionId}`,
            replacementMetadata,
            null,
            namespace,
            source.model ?? undefined,
            source.effort ?? undefined,
            source.modelReasoningEffort ?? undefined,
            operation.replacementSessionId
        )

        // A previous request can have spawned the target but lost the source
        // link acknowledgement. Do not ask the runner again in that case.
        if (replacement.active) {
            return this.finishOpenCodeClear(sessionId, namespace, operation.replacementSessionId, operation)
        }

        // Do not supply a native OpenCode resume id. existingSessionId is only
        // the preallocated HAPI row; OpenCode starts a brand-new native thread.
        const spawned = await this.spawnSession(
            metadata.machineId,
            metadata.path,
            'opencode',
            source.model ?? undefined,
            source.modelReasoningEffort ?? undefined,
            false,
            undefined,
            undefined,
            undefined,
            source.effort ?? undefined,
            source.permissionMode ?? metadata.preferredPermissionMode,
            source.serviceTier ?? undefined,
            operation.replacementSessionId,
            source.collaborationMode
        )
        if (spawned.type === 'error') {
            const message = spawned.workspaceMissing ? `${spawned.message} Restore the workspace, then retry.` : spawned.message
            this.persistClearOperationState(sessionId, namespace, operation, message, spawned.workspaceMissing)
            return {
                type: 'error', message, code: 'spawn_failed',
                ...(spawned.workspaceMissing ? { workspaceMissing: true } : {}),
            }
        }
        if (spawned.sessionId !== operation.replacementSessionId) {
            const message = 'Runner returned an unexpected OpenCode clear replacement id'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return { type: 'error', message, code: 'spawn_failed' }
        }

        return this.finishOpenCodeClear(sessionId, namespace, operation.replacementSessionId, operation)
    }

    private finishOpenCodeClear(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): ClearOpencodeSessionResult {
        if (!operation) {
            return {
                type: 'error',
                message: 'OpenCode clear operation was not persisted',
                code: 'replacement_link_failed'
            }
        }
        try {
            const moved = this.store.messages.moveUninvokedMessages(sessionId, replacementSessionId)
            if (moved > 0) {
                this.eventPublisher.emit({ type: 'messages-invalidated', sessionId })
                this.eventPublisher.emit({ type: 'messages-invalidated', sessionId: replacementSessionId })
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : 'Could not move scheduled prompts to the fresh OpenCode session'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return { type: 'error', message, code: 'replacement_link_failed' }
        }
        // Move outliving jobs before writing supersededBySessionId. resolveAttachedJobSessionId
        // follows that link; without a transfer, heartbeats on the retained source id hit the
        // empty replacement while the meter row stays frozen on the archived source.
        this.transferAttachedJobs(sessionId, replacementSessionId, namespace)
        if (!this.persistClearReplacement(sessionId, namespace, replacementSessionId, operation)) {
            const message = 'Fresh OpenCode session started but the archived source could not be linked'
            this.persistClearOperationState(sessionId, namespace, operation, message)
            return {
                type: 'error',
                message,
                code: 'replacement_link_failed'
            }
        }
        this.messageService.releaseDeliverableQueuedMessages(replacementSessionId)
        return { type: 'success', sessionId: replacementSessionId }
    }

    private transitionClearOperation(
        sessionId: string,
        namespace: string,
        expected: NonNullable<NonNullable<Session['metadata']>['opencodeClearOperation']>,
        state: 'abort-needed' | 'cleanup-confirmed'
    ): boolean {
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            const current = latest.metadata.opencodeClearOperation
            if (current?.replacementSessionId === expected.replacementSessionId && current.state === state) return true
            if (current?.replacementSessionId !== expected.replacementSessionId || current.state !== expected.state) return false
            const result = this.store.transitionOpenCodeClearOperation(sessionId, {
                ...latest.metadata,
                opencodeClearOperation: { ...expected, state, updatedAt: Date.now(), error: undefined }
            }, latest.metadataVersion, namespace, {
                replacementSessionId: expected.replacementSessionId,
                state: expected.state
            })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private persistClearOperation(
        sessionId: string,
        namespace: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): boolean {
        if (!operation) return false
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.supersededBySessionId) {
                return latest.metadata.supersededBySessionId === operation.replacementSessionId
            }
            const existing = latest.metadata.opencodeClearOperation
            if (existing && existing.replacementSessionId !== operation.replacementSessionId && existing.state !== 'aborted') return false
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...latest.metadata, opencodeClearOperation: operation },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private persistClearOperationState(
        sessionId: string,
        namespace: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation'],
        error: string,
        workspaceMissing?: boolean
    ): void {
        if (!operation) return
        this.persistClearOperation(sessionId, namespace, {
            ...operation,
            state: 'failed',
            updatedAt: Date.now(),
            error: error.slice(0, 500),
            ...(workspaceMissing ? { workspaceMissing: true } : {})
        })
    }

    private persistClearReplacement(
        sessionId: string,
        namespace: string,
        replacementSessionId: string,
        operation: NonNullable<Session['metadata']>['opencodeClearOperation']
    ): boolean {
        if (!operation) return false
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.supersededBySessionId) {
                return latest.metadata.supersededBySessionId === replacementSessionId
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                {
                    ...latest.metadata,
                    supersededBySessionId: replacementSessionId,
                    opencodeClearOperation: {
                        ...operation,
                        state: 'completed',
                        updatedAt: Date.now(),
                        error: undefined
                    }
                },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result !== 'version-mismatch') return false
            this.sessionCache.refreshSession(sessionId)
        }
        return false
    }

    private resolveFlavor(session: Session): AgentFlavor {
        const flavor = session.metadata?.flavor
        return isKnownFlavor(flavor) ? flavor : 'claude'
    }

    private resolveAgentResumeId(session: Session, namespace: string): string | null {
        const metadata = session.metadata
        if (!metadata) {
            return null
        }

        // Only the resolved flavor's declared id is honored; a stale id from
        // another flavor cannot become this session's resume target.
        const flavor = this.resolveFlavor(session)
        const nativeId = getNativeSessionId(metadata, flavor)
        if (nativeId !== undefined) return nativeId

        const recovery = getNativeIdRecoverySource(flavor)
        if (recovery === null) return null
        return this.recoverNativeIdFromMessages[recovery](session.id, namespace, getNativeSessionIdField(flavor))
    }

    resolveLocalResumeTarget(sessionId: string, namespace: string): LocalResumeTargetResult {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        if (this.archivedForkPending(access.sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is pending; retry that fork before resuming', code: 'resume_unavailable' }
        }

        const session = access.session
        const metadata = session.metadata
        if (metadata?.codexRuntime?.kind === 'attached') {
            return { type: 'error', message: 'Open this Codex session on the owning desktop to sync it, or use hapi attach for a manual bridge. HAPI cannot cold-resume it.', code: 'resume_unavailable' }
        }
        if (!metadata || typeof metadata.path !== 'string' || metadata.path.length === 0) {
            return { type: 'error', message: 'Session metadata missing path', code: 'resume_unavailable' }
        }

        const agentSessionId = this.resolveAgentResumeId(session, namespace)
        if (!agentSessionId) {
            return {
                type: 'error',
                message: 'Resume session ID unavailable. Start a new session in this directory, or retry after the agent has initialized.',
                code: 'resume_unavailable'
            }
        }

        return {
            type: 'success',
            target: {
                sessionId: access.sessionId,
                flavor: this.resolveFlavor(session),
                directory: metadata.path,
                machineId: metadata.machineId,
                host: metadata.host,
                active: session.active,
                thinking: session.thinking,
                controlledByUser: session.agentState?.controlledByUser === true,
                agentSessionId,
                model: session.model ?? null,
                effort: session.effort ?? null,
                modelReasoningEffort: session.modelReasoningEffort ?? null,
                permissionMode: session.permissionMode,
                collaborationMode: session.collaborationMode,
                copilotAgentMode: session.copilotAgentMode
            }
        }
    }

    listLocalResumableSessions(namespace: string, opts?: { machineId?: string }): ResumableSession[] {
        return this.getSessionsByNamespace(namespace)
            .map((session) => this.resolveLocalResumeTarget(session.id, namespace))
            .filter((result): result is { type: 'success'; target: LocalResumeTarget } => result.type === 'success')
            .map(({ target }) => {
                const session = this.getSessionByNamespace(target.sessionId, namespace)
                return {
                    sessionId: target.sessionId,
                    flavor: target.flavor,
                    directory: target.directory,
                    machineId: target.machineId,
                    host: target.host,
                    active: target.active,
                    thinking: target.thinking,
                    controlledByUser: target.controlledByUser,
                    agentSessionId: target.agentSessionId,
                    model: target.model,
                    effort: target.effort,
                    modelReasoningEffort: target.modelReasoningEffort,
                    permissionMode: target.permissionMode,
                    collaborationMode: target.collaborationMode,
                    copilotAgentMode: target.copilotAgentMode,
                    updatedAt: session?.updatedAt ?? 0,
                    name: session?.metadata?.name,
                    summary: session?.metadata?.summary?.text,
                    promptTitle: session?.metadata?.promptTitle,
                    firstUserMessage: this.resolveFirstUserMessage(target.sessionId)
                }
            })
            .filter((session) => !opts?.machineId || session.machineId === opts.machineId)
            .sort((a, b) => b.updatedAt - a.updatedAt)
    }

    /**
     * Intentional terminal revive of an inactive session (`hapi resume`,
     * `hapi claude --resume`): clear a hub-authored archive before the CLI
     * reopens the row with `--existing-session-id`, the same way hub reopen
     * does before spawning. The #1911 guard still rejects CLI metadata writes
     * that try to un-archive on their own.
     */
    async prepareLocalResume(sessionId: string, namespace: string): Promise<LocalResumePrepareResult> {
        const access = this.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return access.reason === 'access-denied'
                ? { type: 'error', message: 'Session access denied', code: 'access_denied' }
                : { type: 'error', message: 'Session not found', code: 'session_not_found' }
        }
        if (access.session.active) {
            return { type: 'error', message: 'Session is active; hand it off before reopening locally', code: 'session_active' }
        }
        const metadata = access.session.metadata
        if (metadata?.lifecycleState !== 'archived' || metadata.archivedBy !== 'hub') {
            return { type: 'success', revived: false }
        }
        await this.sessionCache.clearSessionArchiveMetadata(access.sessionId)
        return { type: 'success', revived: true }
    }

    /**
     * Find the HAPI session that owns a native Claude session id (current or
     * rotated-away), so a terminal `hapi claude --resume <id>` reopens that
     * session instead of minting a duplicate HAPI id. `target: null` means no
     * HAPI session owns the id yet.
     */
    resolveLocalResumeTargetByAgentSessionId(
        agentSessionId: string,
        namespace: string,
        opts?: { machineId?: string }
    ): LocalResumeTargetByAgentResult {
        const candidates: Array<{ session: Session; match: 'current' | 'historical' }> = []
        for (const session of this.getSessionsByNamespace(namespace)) {
            if (this.resolveFlavor(session) !== 'claude') continue
            const metadata = session.metadata
            if (opts?.machineId && metadata?.machineId && metadata.machineId !== opts.machineId) continue
            const match = matchesClaudeSessionId(metadata, agentSessionId)
            if (match) candidates.push({ session, match })
        }
        if (candidates.length === 0) {
            return { type: 'success', target: null, historical: false }
        }

        // Current-id owners beat historical ones; then the live row; then recency.
        candidates.sort((a, b) => {
            if (a.match !== b.match) return a.match === 'current' ? -1 : 1
            if (a.session.active !== b.session.active) return a.session.active ? -1 : 1
            return b.session.updatedAt - a.session.updatedAt
        })
        const best = candidates[0]!
        const result = this.resolveLocalResumeTarget(best.session.id, namespace)
        if (result.type === 'error') {
            return { type: 'error', message: result.message, code: 'resume_unavailable' }
        }
        return { type: 'success', target: result.target, historical: best.match === 'historical' }
    }

    private resolveFirstUserMessage(sessionId: string): string | undefined {
        for (const message of this.store.messages.getFirstMessages(sessionId, 50)) {
            const roleWrapped = unwrapRoleWrappedRecordEnvelope(message.content)
            const text = roleWrapped?.role === 'user'
                ? extractUserMessageText(roleWrapped.content)
                : roleWrapped?.role === 'agent'
                    ? extractClaudeUserMessageTextFromAgentOutput(roleWrapped.content)
                    : undefined
            if (text) return text
        }

        return undefined
    }

    /**
     * tiann/hapi#824 — sync-on-open auto-migration. Returns the (possibly
     * refreshed-from-cache) session. If the session is a legacy stream-json
     * Cursor session AND the env flag is on, attempts a transplant migration
     * synchronously before the caller spawns the runner.
     *
     * The migrator's verify probe runs in an isolated HAPI_HOME (see
     * verifyInTempHome), so this method is safe to call even when other ACP
     * transports are alive on the host: per tiann/hapi#832, two `agent acp`
     * processes coexist on the same host without conflict, and swear01's
     * tiann/hapi#835 refactors the agent-acp-active lock into a cross-process
     * refcount that explicitly supports this. We rely on #835 landing before
     * this PR — see manifest layer ordering and the dependency note in
     * PR #34's body.
     *
     * Failure modes are all soft — the session is returned unchanged and the
     * caller proceeds with the legacy launcher.
     */
    private async maybeAutoMigrateLegacyCursorSession(session: Session, namespace: string): Promise<Session> {
        const md = session.metadata
        const flagRaw = process.env.HAPI_CURSOR_LEGACY_AUTO_MIGRATE?.trim().toLowerCase() ?? ''
        console.info('[auto-migrate] considering', {
            sessionId: session.id,
            flavor: md?.flavor ?? null,
            proto: md?.cursorSessionProtocol ?? null,
            hasCursorId: typeof md?.cursorSessionId === 'string' && md.cursorSessionId.length > 0,
            envFlag: flagRaw === '' ? '(unset; default on)' : flagRaw
        })

        if (flagRaw === '0' || flagRaw === 'false' || flagRaw === 'no' || flagRaw === 'off') {
            console.info('[auto-migrate] skipped: env flag disabled', { sessionId: session.id })
            return session
        }
        if (!md || md.flavor !== 'cursor') {
            console.info('[auto-migrate] skipped: not a cursor session', { sessionId: session.id, flavor: md?.flavor ?? null })
            return session
        }
        if (md.cursorSessionProtocol === 'acp') {
            console.info('[auto-migrate] skipped: already ACP', { sessionId: session.id })
            return session
        }
        if (typeof md.cursorSessionId !== 'string' || md.cursorSessionId.length === 0) {
            console.info('[auto-migrate] skipped: no cursorSessionId', { sessionId: session.id })
            return session
        }

        console.info('[auto-migrate] starting transplant', { sessionId: session.id, cursorSessionId: md.cursorSessionId })
        // UX A++: surface the migration to the user via a banner in the
        // web UI. We set `cursorMigrationState='in_progress'` on the row
        // BEFORE the long-running transplant; the sessionCache.refresh()
        // call emits a `session-updated` SSE event the web client uses to
        // render the banner. The flag is cleared on success by the same
        // metadata write that flips cursorSessionProtocol to 'acp' (see
        // flipCursorSessionProtocolToAcp) so the banner disappears in the
        // same render tick the chat re-renders as ACP — no flicker. On
        // failure we clear the flag explicitly in the catch path below.
        const flagSet = this.setCursorMigrationStateInProgress(session.id, namespace)
        let bannerCleanupNeeded = flagSet
        try {
            const migrator = this.buildMigratorForRequest({})
            // Codex #34 P2 (round 13): for inactive rows whose metadata
            // still reads `lifecycleState === 'running'` (e.g. orphaned by
            // a hub crash where the lifecycle transition didn't land), the
            // migrator's preflight refuses with `running_refused` unless
            // `forceArchiveRunning` is true. resumeSession's caller-side
            // guard already ensured `session.active === false` (see the
            // early-return above), so we know there's no runner to yank;
            // the `running` lifecycle is stale metadata, not a live agent.
            // This is exactly the stale-row case the sync-on-open path is
            // meant to clean up — refusing here would defeat the whole
            // point and silently fall back to the legacy launcher forever.
            const outcome = await migrator.migrateOne(session, { forceArchiveRunning: true })
            if (outcome.ok) {
                console.info('[auto-migrate] success', {
                    sessionId: session.id,
                    cursorSessionId: md.cursorSessionId,
                    acpSessionId: outcome.acpSessionId,
                    durationMs: outcome.durationMs,
                    sourceRemoved: outcome.sourceRemoved,
                    replayNotifications: outcome.replayNotifications,
                    lastUsedModelPreserved: outcome.lastUsedModelPreserved
                })
                // Successful migration already cleared the flag atomically
                // in flipCursorSessionProtocolToAcp; skip the cleanup write.
                bannerCleanupNeeded = false
                const refreshed = this.sessionCache.getSessionByNamespace(session.id, namespace)
                if (refreshed) return refreshed
                return session
            }
            // tiann/hapi#872: ambiguous source store OR size-mismatch
            // means the migrator refused to transplant likely-alien
            // content. Surface this to the UI banner instead of silently
            // clearing the in-progress flag, so the operator can act
            // (verify which workspace-hash drawer holds the real history,
            // delete the stale siblings, retry) rather than have us
            // silently fall back to the legacy launcher and pretend the
            // ambiguity never happened.
            if (outcome.reason === 'ambiguous_legacy_store' || outcome.reason === 'size_mismatch') {
                console.warn('[auto-migrate] refusing to transplant; surfacing ambiguous banner', {
                    sessionId: session.id,
                    reason: outcome.reason,
                    message: outcome.message
                })
                const promoted = this.setCursorMigrationStateAmbiguous(session.id, namespace)
                if (promoted) {
                    // We replaced the in-progress flag with the
                    // ambiguous flag; the cleanup write below would
                    // wipe both, so suppress it.
                    bannerCleanupNeeded = false
                } else {
                    // Promotion to 'ambiguous' failed (cache miss, repeated
                    // version-mismatch, or non-version write failure). The
                    // operator-facing warning above already fired; the
                    // finally{} block will fall through to clear the
                    // in-progress flag so the user is not left with a
                    // permanent "Upgrading..." banner. Log so the gap is
                    // diagnosable from journalctl. tiann/hapi#872.
                    console.warn('[auto-migrate] failed to promote cursorMigrationState to "ambiguous"; banner will clear via cleanup', {
                        sessionId: session.id,
                        reason: outcome.reason
                    })
                }
                return session
            }
            // Soft fail — log and let the legacy launcher handle it.
            console.info('[auto-migrate] legacy cursor session left as stream-json', {
                sessionId: session.id,
                reason: outcome.reason,
                message: outcome.message
            })
        } catch (err) {
            console.warn('[auto-migrate] unexpected error; falling back to legacy launcher', {
                sessionId: session.id,
                err: err instanceof Error ? err.message : String(err)
            })
        } finally {
            // Failure or exception path: clear the in-progress banner flag
            // so the user isn't left with a permanent "Upgrading..." banner
            // even though we silently fell back to the legacy launcher.
            if (bannerCleanupNeeded) {
                this.clearCursorMigrationState(session.id, namespace)
            }
        }
        return session
    }

    /**
     * Replace `cursorMigrationState='in_progress'` with `'ambiguous'` so
     * the web banner can switch from "Upgrading..." to "Manual resolution
     * needed". Returns true if the new flag persisted. tiann/hapi#872.
     */
    private setCursorMigrationStateAmbiguous(sessionId: string, namespace: string): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.cursorMigrationState === 'ambiguous') return true
            const nextMetadata = { ...latest.metadata, cursorMigrationState: 'ambiguous' as const }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return false
        }
        return false
    }

    /**
     * Set `metadata.cursorMigrationState='in_progress'` on the session row
     * with a single retry on version-mismatch. Returns true if the flag was
     * persisted (so the caller knows the finally-cleanup is required), false
     * if the write failed entirely — in which case the banner never appeared
     * and there's nothing to clean up. UX A++ helper for the auto-migrate
     * banner; see maybeAutoMigrateLegacyCursorSession.
     */
    private setCursorMigrationStateInProgress(sessionId: string, namespace: string): boolean {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return false
            if (latest.metadata.cursorMigrationState === 'in_progress') return true
            const nextMetadata = { ...latest.metadata, cursorMigrationState: 'in_progress' as const }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return true
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return false
        }
        return false
    }

    /**
     * Clear `metadata.cursorMigrationState` (failure / exception cleanup).
     * Idempotent; safe to call when the flag was never set. UX A++ helper.
     */
    private clearCursorMigrationState(sessionId: string, namespace: string): void {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return
            if (latest.metadata.cursorMigrationState === undefined) return
            const nextMetadata: typeof latest.metadata = { ...latest.metadata }
            delete nextMetadata.cursorMigrationState
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                nextMetadata,
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result === 'version-mismatch') {
                this.sessionCache.refreshSession(sessionId)
                continue
            }
            return
        }
    }

    /** Inactive session with directory path but no agent thread and no prior user turn. */
    private canFreshSpawnNeverStartedSession(session: Session, sessionId: string, namespace: string): boolean {
        const metadata = session.metadata
        if (metadata?.codexRuntime?.kind === 'attached') return false
        if (!metadata || typeof metadata.path !== 'string' || metadata.path.length === 0) {
            return false
        }
        if (this.resolveAgentResumeId(session, namespace)) {
            return false
        }
        // After /clear the hub history still has the discarded transcript id.
        // Reopen must start a fresh Claude thread in the same HAPI session
        // rather than resume_unavailable just because messages exist.
        if (this.hasClaudeContextResetWithoutNativeId(session)) {
            return true
        }
        return this.store.messages.getFirstMessages(sessionId, 1).length === 0
    }

    // KNOWN GAP (tiann/hapi#3215, declined on #3061): once a source reads
    // true here (state !== 'aborted', including the 'failed' state a
    // confirmed missing-workspace clear rejection leaves), both
    // resumeSessionUnlocked and reopenSessionUnlocked short-circuit as
    // "replaced by /clear" before reaching clearOpenCodeSessionOnce's
    // existing retry-reset logic - so restoring the workspace directory
    // gives the user no way back in through the normal resume/reopen
    // workflow. Needs a new retry entry point, not a quick patch.
    private isOpenCodeClearSource(session: Session): boolean {
        const metadata = session.metadata
        return metadata?.flavor === 'opencode'
            && (metadata.archiveReason === 'Cleared by /clear'
                || (metadata.opencodeClearOperation !== undefined && metadata.opencodeClearOperation.state !== 'aborted')
                || metadata.supersededBySessionId !== undefined)
    }

    // Pi/PTY and reserved OpenCode recovery sometimes clean up a failed
    // child in place. Recheck after awaits: a job may have registered since
    // the spawn. Keep the existing quarantine rather than killing its owner.
    private async stopResumeChild(machineId: string, sessionId: string) {
        const job = this.store.sessionJobs.getPrimaryRunning(sessionId)
        if (job) {
            console.warn('[resume] cleanup deferred to protect a running job', { sessionId, jobKey: job.key })
            return 'still_alive' as const
        }
        return await this.rpcGateway.stopRunnerSession(machineId, sessionId)
    }

    private async recoverInactiveReservedClear(session: Session, namespace: string): Promise<boolean> {
        const operation = session.metadata?.opencodeClearOperation
        const machineId = session.metadata?.machineId
        if (session.active || operation?.state !== 'reserved' || !machineId) return false
        try {
            const status = await this.stopResumeChild(machineId, session.id)
            if (status === 'still_alive' || status === 'unknown') return false
            return this.abortOpenCodeClearSession(
                session.id, namespace, operation.replacementSessionId, 'reserved', true
            ).type === 'success'
        } catch {
            return false
        }
    }

    async resumeSession(sessionId: string, namespace: string, opts?: { permissionMode?: PermissionMode }): Promise<ResumeSessionResult> {
        if (this.archivedForkPending(sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        const isPty = this.isPtySession(sessionId, namespace)
        if (!isPty) {
            const existing = this.resumeTails.get(sessionId)
            if (existing) return await existing
        }

        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        this.historyActionsInFlight.add(sessionId)
        const promise = (async () => {
            try {
                return await this.resumeSessionUnlocked(sessionId, namespace, opts)
            } finally {
                this.historyActionsInFlight.delete(sessionId)
                this.resumeTails.delete(sessionId)
            }
        })()
        if (!isPty) {
            this.resumeTails.set(sessionId, promise)
        }
        return await promise
    }

    private async resumeSessionUnlocked(sessionId: string, namespace: string, opts?: { permissionMode?: PermissionMode }): Promise<ResumeSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        let initialSession = access.session
        if (initialSession.metadata?.codexResumePending) {
            if (!this.reconcileCodexResume(initialSession)) {
                return { type: 'error', message: 'Codex resume startup is still unconfirmed. Waiting for the original session; no process was stopped.', code: 'resume_failed', rollbackSafe: false }
            }
            initialSession = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? initialSession
        }
        if (await this.recoverInactiveReservedClear(initialSession, namespace)) {
            initialSession = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? initialSession
        }
        if (this.isOpenCodeClearSource(initialSession)) {
            return {
                type: 'error',
                message: 'This OpenCode session was replaced by /clear',
                code: 'resume_unavailable'
            }
        }
        const initialPtyMode =
            (initialSession.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
        if (initialPtyMode && this.ptyResumeInFlightIds.has(access.sessionId)) {
            return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
        }
        if (
            initialPtyMode
            && this.ptyResumeQuarantinedIds.has(access.sessionId)
            && !initialSession.metadata?.ptyResumeAttempt
        ) {
            return { type: 'error', message: 'PTY resume cleanup is incomplete', code: 'resume_failed', rollbackSafe: false }
        }
        if (initialSession.metadata?.ptyResumeAttempt) {
            const reconciled = await this.reconcilePersistedPtyResumeAttempt(initialSession)
            if (!reconciled) {
                return {
                    type: 'error',
                    message: 'PTY resume timed out and the child is still active',
                    code: 'resume_failed',
                    rollbackSafe: false,
                }
            }
            this.ptyResumeQuarantinedIds.delete(access.sessionId)
            initialSession = this.sessionCache.getSessionByNamespace(access.sessionId, namespace) ?? initialSession
        }
        // Left by an earlier resume whose child could not be cleaned up yet,
        // for example because a job was still running. If it still cannot be,
        // the check before the spawn refuses this resume.
        if (
            !initialSession.active
            && initialSession.metadata?.piResumeAttempt
            && !this.piResumeInFlightIds.has(access.sessionId)
            && await this.reconcilePersistedPiResumeAttempt(initialSession)
        ) {
            initialSession = this.sessionCache.getSessionByNamespace(access.sessionId, namespace) ?? initialSession
        }
        if (initialSession.active) {
            return { type: 'success', sessionId: access.sessionId }
        }

        // tiann/hapi#824 — invisible, automatic, per-session ACP migration on
        // first open. If this is a legacy stream-json Cursor session and we
        // can safely migrate it right now (no other agent acp transport
        // would block the post-migration ACP launcher), run the transplant
        // synchronously before resuming. The user sees the regular session
        // loading state for ~3–5s longer; the session opens as ACP.
        const session = await this.maybeAutoMigrateLegacyCursorSession(initialSession, namespace)

        const targetResult = this.resolveLocalResumeTarget(access.sessionId, namespace)
        let flavor: AgentFlavor
        let resumeToken: string | undefined
        let directory: string
        // A never-started session's prior launch attempt never created a
        // native thread or a single message, so its workspace directory may
        // never have been created either - unlike a genuine resume (the
        // other branch), it must not be forced through the
        // missing-workspace approval gate just because it carries an
        // existingSessionId (tiann/hapi#2950's isResumeSpawn() otherwise
        // treats any existingSessionId as "must already exist"). But a
        // registered hostPid is evidence of a PRIOR launch even on a row
        // with no native thread or message (e.g. a remote Claude session
        // that registered its process before its first prompt) - that
        // workspace may genuinely have been used, so this still attempts a
        // fresh spawn (there is no native thread to resume into either
        // way), but must not skip the approval gate the way a genuinely
        // untouched row can.
        let isNeverStartedFreshSpawn = false
        let approveFreshSpawnDirectoryCreation = false

        if (targetResult.type === 'success') {
            flavor = targetResult.target.flavor
            resumeToken = targetResult.target.agentSessionId
            directory = targetResult.target.directory
        } else if (
            targetResult.code === 'resume_unavailable'
            && this.canFreshSpawnNeverStartedSession(session, access.sessionId, namespace)
        ) {
            const metadata = session.metadata!
            flavor = this.resolveFlavor(session)
            resumeToken = undefined
            directory = metadata.path
            isNeverStartedFreshSpawn = true
            approveFreshSpawnDirectoryCreation = !(typeof metadata.hostPid === 'number' && metadata.hostPid > 0)
        } else {
            return targetResult
        }

        const metadata = session.metadata!

        const targetMachine = this.resolveOnlineMachineForSession(
            session,
            namespace,
            {
                strictMachineId: flavor === 'cursor'
                    || ((flavor === 'pi' || flavor === 'opencode' || flavor === 'dsh') && resumeToken !== undefined)
            }
        )
        if (!targetMachine) {
            return { type: 'error', message: 'No machine online', code: 'no_machine_online' }
        }

        if (flavor === 'pi' && resumeToken && targetMachine.runnerState?.capabilities?.piExistingSessionResume !== true) {
            return { type: 'error', message: 'Pi resume requires an upgraded runner', code: 'resume_failed' }
        }

        const requiresPiNativeReady = flavor === 'pi' && resumeToken !== undefined
        if (requiresPiNativeReady) {
            if (this.isPiResumeBlocked(access.sessionId)) {
                return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
            }
            this.piResumeInFlightIds.add(access.sessionId)
            this.sessionReadyIds.delete(access.sessionId)
            try {
                await this.writePiResumeAttempt(access.sessionId, namespace, {
                    state: 'resuming',
                    machineId: targetMachine.id,
                    startedAt: Date.now(),
                    archiveSnapshot: {
                        lifecycleState: metadata.lifecycleState,
                        lifecycleStateSince: metadata.lifecycleStateSince,
                        archivedBy: metadata.archivedBy,
                        archiveReason: metadata.archiveReason,
                    },
                })
            } catch {
                this.piResumeInFlightIds.delete(access.sessionId)
                return { type: 'error', message: 'Failed to record Pi resume attempt', code: 'resume_failed' }
            }
        }

        if (getNativeChatStore(flavor) === 'cursor' && resumeToken) {
            try {
                const chatStatus = await this.rpcGateway.getCursorChatStoreStatus(
                    targetMachine.id,
                    directory,
                    resumeToken,
                    metadata.homeDir
                )
                if (!chatStatus.onDisk) {
                    return {
                        type: 'error',
                        message: 'Cursor chat data is no longer available on the recorded machine',
                        code: 'resume_unavailable'
                    }
                }
                // Thread dir without store.db: nothing was ever persisted, so
                // there is nothing to resume; start a fresh Cursor thread.
                if (chatStatus.store === 'empty') {
                    resumeToken = undefined
                }
            } catch (error) {
                // Soft-fail on probe skew / missing handler (#1084): definitive
                // onDisk:false still blocks above; probe errors must not be
                // reported as missing chat data.
                const message = error instanceof Error ? error.message : 'Failed to inspect Cursor chat store'
                console.warn('[resume] Cursor chat-store probe failed; proceeding with reopen attempt', {
                    sessionId: access.sessionId,
                    machineId: targetMachine.id,
                    message
                })
            }
        }

        let forkSession = false
        let resumeSessionAt: string | undefined
        if (flavor === 'claude' && resumeToken) {
            try {
                const transcriptStatus = await this.rpcGateway.getClaudeTranscriptStatus(
                    targetMachine.id,
                    directory,
                    resumeToken
                )
                if (!transcriptStatus.onDisk) {
                    const pendingForkSource = session.metadata?.claudePendingForkSourceId?.trim()
                    // A successful Claude fork can bind a distinct child id
                    // before the child writes a transcript. Recreate the fork
                    // from the persisted source instead of probing only the
                    // missing child id.
                    if (pendingForkSource) {
                        // Without a saved boundary, Claude versions lacking
                        // historical fork support never captured where the
                        // fork started. The source may have advanced since
                        // then; recreating without a boundary would fork from
                        // its CURRENT tip, diverging from the hub history the
                        // child's row still shows. Fail closed rather than
                        // guess which point the operator intended.
                        const pendingBoundary = session.metadata?.claudePendingForkResumeAt?.trim()
                        if (!pendingBoundary) {
                            return {
                                type: 'error',
                                message: 'Claude fork cannot be recreated without a saved resume boundary',
                                code: 'resume_unavailable'
                            }
                        }
                        const sourceStatus = await this.rpcGateway.getClaudeTranscriptStatus(
                            targetMachine.id,
                            directory,
                            pendingForkSource
                        )
                        if (!sourceStatus.onDisk) {
                            return {
                                type: 'error',
                                message: 'Claude fork source transcript is no longer available on the recorded machine',
                                code: 'resume_unavailable'
                            }
                        }
                        resumeToken = pendingForkSource
                        forkSession = true
                        resumeSessionAt = pendingBoundary
                    } else if (session.metadata?.claudeAwaitingTranscript === true) {
                        // Fresh SessionStart can persist an id before the first
                        // turn writes a transcript. Reopen that window as a new
                        // start; a previously materialized miss still hard-fails.
                        resumeToken = undefined
                    } else {
                        return {
                            type: 'error',
                            message: 'Claude session transcript is no longer available on the recorded machine',
                            code: 'resume_unavailable'
                        }
                    }
                }
            } catch (error) {
                // Soft-fail on probe skew / missing handler (same spirit as #1084).
                // CLI-side hard-fail + resume-mismatch guard still protect the
                // durable claudeSessionId if an older runner lacks the RPC.
                const message = error instanceof Error ? error.message : 'Failed to inspect Claude transcript'
                console.warn('[resume] Claude transcript probe failed; proceeding with reopen attempt', {
                    sessionId: access.sessionId,
                    machineId: targetMachine.id,
                    message
                })
            }
        }

        const storedPermissionMode = opts?.permissionMode
            ?? session.permissionMode
            ?? session.metadata?.preferredPermissionMode
        // Resume is a launch, and the runner rejects a mode that only a running
        // session offers (agy `auto`), so that one resolves onto a launchable
        // mode. Any other mode passes through: launch-only presets (dsh
        // `read-only`) are not in the offered catalog and must be kept.
        const isSessionOnlyMode = storedPermissionMode !== undefined
            && isPermissionModeAllowedForFlavor(storedPermissionMode, flavor)
            && !getLaunchablePermissionModesForFlavor(flavor).includes(storedPermissionMode)
        const preferredPermissionMode = isSessionOnlyMode
            ? resolvePermissionModeForFlavor(storedPermissionMode, flavor)
            : storedPermissionMode
        const resumedStartingMode =
            (session.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
                ? 'pty'
                : undefined
        if (resumedStartingMode === 'pty') {
            if (this.ptyResumeInFlightIds.has(access.sessionId)) {
                return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
            }
            this.ptyResumeInFlightIds.add(access.sessionId)
            // Persist before spawn so a Hub restart cannot forget an in-place
            // child whose readiness outcome is still unknown.
            try {
                await this.writePtyResumeAttempt(access.sessionId, namespace, {
                    state: 'resuming',
                    machineId: targetMachine.id,
                    startedAt: Date.now(),
                    archiveSnapshot: {
                        lifecycleState: metadata.lifecycleState,
                        lifecycleStateSince: metadata.lifecycleStateSince,
                        archivedBy: metadata.archivedBy,
                        archiveReason: metadata.archiveReason,
                    },
                })
            } catch {
                this.ptyResumeInFlightIds.delete(access.sessionId)
                return { type: 'error', message: 'Failed to record PTY resume attempt', code: 'resume_failed' }
            }
            // PTY reopen intentionally reuses the archived session id. Any
            // readiness bit from the previous process must not satisfy the
            // replacement process's readiness barrier.
            this.sessionReadyIds.delete(access.sessionId)
        }
        let piResumeSucceeded = false
        let ptyResumeSucceeded = false
        try {
            // #1911 M1: clear archived lifecycle immediately before spawn so the
            // CLI is not refused / cannot CAS-resurrect. Pi/PTY attempt rows
            // above already captured archiveSnapshot while the row was archived.
            const liveBeforeSpawn = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                ?? this.sessionCache.refreshSession(access.sessionId)
            // Plain (non-Pi, non-PTY) resumes have no attempt row of their own
            // to carry this - capture it here so a confirmed non-start can
            // restore it below, instead of leaving the row inactive and no
            // longer archived after a rejection that never happens to a
            // live, successfully-resumed session.
            const archiveSnapshotBeforeClear = (!requiresPiNativeReady && resumedStartingMode !== 'pty'
                && liveBeforeSpawn?.metadata?.lifecycleState === 'archived')
                ? {
                    lifecycleState: liveBeforeSpawn.metadata.lifecycleState,
                    lifecycleStateSince: liveBeforeSpawn.metadata.lifecycleStateSince,
                    archivedBy: liveBeforeSpawn.metadata.archivedBy,
                    archiveReason: liveBeforeSpawn.metadata.archiveReason,
                }
                : undefined
            if (liveBeforeSpawn?.metadata?.lifecycleState === 'archived') {
                try {
                    await this.sessionCache.clearSessionArchiveMetadata(access.sessionId)
                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Failed to clear archive metadata'
                    return { type: 'error', message, code: 'resume_failed' }
                }
            }

            if (flavor === 'codex' && resumeToken) {
                this.sessionReadyIds.delete(access.sessionId)
                this.writeCodexResumePending(access.sessionId, namespace, { machineId: targetMachine.id, nativeSessionId: resumeToken })
            }
            const spawnResult = await this.rpcGateway.spawnSession(
                targetMachine.id,
                directory,
                flavor,
                session.model ?? undefined,
                session.modelReasoningEffort ?? undefined,
                undefined,
                undefined,
                undefined,
                resumeToken,
                session.effort ?? undefined,
                preferredPermissionMode,
                session.serviceTier ?? undefined,
                access.sessionId,
                session.collaborationMode ?? undefined,
                session.copilotAgentMode ?? undefined,
                resumedStartingMode,
                forkSession,
                undefined,
                resumeSessionAt,
                isNeverStartedFreshSpawn && approveFreshSpawnDirectoryCreation ? true : undefined
            )

            if (spawnResult.type !== 'success') {
                // The gateway's message identifies the missing-workspace case
                // but does not bake in a next action - fork callers need a
                // different one (restore then retry the fork, not "resume").
                const message = spawnResult.workspaceMissing
                    ? `${spawnResult.message} Resume again once it exists, or archive this session if you cannot restore it.`
                    : spawnResult.message
                // A confirmed non-start (e.g. the missing-workspace approval
                // gate) never activated this row - restore the archive
                // metadata cleared above rather than leaving it inactive and
                // no longer archived. Only ever restores what this attempt
                // itself cleared; a still-active row (handed off, raced by
                // another resume) must not be overwritten.
                if (spawnResult.childStarted === false && archiveSnapshotBeforeClear) {
                    const current = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                        ?? this.sessionCache.refreshSession(access.sessionId)
                    if (!current?.active) {
                        try {
                            await this.sessionCache.restoreSessionArchiveMetadata(access.sessionId, archiveSnapshotBeforeClear)
                        } catch {
                            // Swallow restore failures - the resume error is the more important signal.
                        }
                    }
                }
                if (flavor === 'codex' && resumeToken) {
                    if (spawnResult.childStarted === false) this.writeCodexResumePending(access.sessionId, namespace, undefined)
                    else return { type: 'error', message, code: 'resume_failed', rollbackSafe: false }
                }
                // childStarted:false (e.g. the missing-workspace approval gate)
                // means the runner refused before exec - no OS child ever
                // started, so there is nothing to terminate or quarantine.
                // Skipping this matches the Codex childStarted:false branch
                // above; running it anyway risked stopRunnerSession reporting
                // an unconfirmed/unknown status for a session with no
                // tracked child and quarantining a plainly retriable rejection.
                if (requiresPiNativeReady && spawnResult.childStarted !== false) {
                    const stopped = await this.terminateInPlacePiResume(
                        targetMachine.id,
                        access.sessionId,
                        namespace
                    )
                    if (!stopped) {
                        await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                        return {
                            type: 'error',
                            message,
                            code: 'resume_failed',
                            rollbackSafe: false,
                        }
                    }
                }
                return { type: 'error', message, code: 'resume_failed' }
            }

            if (requiresPiNativeReady && spawnResult.sessionId !== access.sessionId) {
                const removed = await this.terminateUnexpectedPiTemp(
                    targetMachine.id,
                    spawnResult.sessionId,
                    access.sessionId,
                    namespace
                )
                return {
                    type: 'error',
                    message: removed
                        ? 'Pi runner created an unexpected session; upgrade the runner and retry'
                        : 'Pi runner created an unexpected live session; upgrade the runner and retry',
                    code: 'resume_failed'
                }
            }

            const becameActive = await this.waitForSessionActive(spawnResult.sessionId)
            if (!becameActive) {
                if (resumedStartingMode === 'pty') {
                    const current = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                    const stopped = current
                        ? await this.reconcilePersistedPtyResumeAttempt(current)
                        : false
                    if (!stopped) {
                        this.ptyResumeQuarantinedIds.add(access.sessionId)
                        return {
                            type: 'error',
                            message: 'PTY resume failed and the child is still active',
                            code: 'resume_failed',
                            rollbackSafe: false,
                        }
                    }
                }
                if (requiresPiNativeReady) {
                    const inactive = await this.terminateInPlacePiResume(
                        targetMachine.id,
                        access.sessionId,
                        namespace
                    )
                    if (!inactive) {
                        await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                        return { type: 'error', message: 'Pi resume failed and the child is still active', code: 'resume_failed', rollbackSafe: false }
                    }
                }
                return { type: 'error', message: 'Session failed to become active', code: 'resume_failed' }
            }

            const needsReadyBeforeSuccess = resumedStartingMode === 'pty'
                || requiresPiNativeReady
                || (
                    spawnResult.sessionId !== access.sessionId
                    && flavor === 'cursor'
                    && metadata.cursorSessionProtocol === 'acp'
                )
            if (needsReadyBeforeSuccess) {
                const readyResult = await this.waitForSessionReady(spawnResult.sessionId)
                if (readyResult !== 'ready') {
                    if (resumedStartingMode === 'pty' && readyResult === 'timeout') {
                        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
                        try {
                            status = await this.stopResumeChild(
                                targetMachine.id,
                                spawnResult.sessionId
                            )
                        } catch {
                            status = 'still_alive'
                        }
                        let inactive = false
                        if (status === 'already_gone') {
                            const current = this.sessionCache.getSession(spawnResult.sessionId)
                            if (current?.active) {
                                this.handleSessionEnd({ sid: spawnResult.sessionId, time: Date.now(), reason: 'error' })
                            }
                            inactive = true
                        } else if (status === 'stopped') {
                            inactive = await this.waitForSessionInactive(spawnResult.sessionId)
                        }
                        if (!inactive) {
                            this.ptyResumeQuarantinedIds.add(access.sessionId)
                            try {
                                const existingAttempt = this.sessionCache.getSession(access.sessionId)
                                    ?.metadata?.ptyResumeAttempt
                                await this.writePtyResumeAttempt(access.sessionId, namespace, {
                                    ...existingAttempt,
                                    state: 'quarantined',
                                    machineId: targetMachine.id,
                                    startedAt: Date.now(),
                                })
                            } catch {
                                // The durable pre-spawn `resuming` marker remains
                                // the restart-safe fail-closed source of truth.
                            }
                            return {
                                type: 'error',
                                message: 'PTY resume timed out and the child is still active',
                                code: 'resume_failed',
                                rollbackSafe: false,
                            }
                        }
                    }
                    if (requiresPiNativeReady && readyResult !== 'ended') {
                        const inactive = await this.terminateInPlacePiResume(
                            targetMachine.id,
                            access.sessionId,
                            namespace
                        )
                        if (!inactive) {
                            await this.quarantinePiResume(access.sessionId, namespace, targetMachine.id)
                            return { type: 'error', message: 'Pi native resume timed out and the child is still active', code: 'resume_failed', rollbackSafe: false }
                        }
                    }
                    if (resumedStartingMode === 'pty') {
                        try {
                            // Child stopped after timeout — restore archive from
                            // the attempt snapshot (clear-before-spawn already ran).
                            await this.writePtyResumeAttempt(access.sessionId, namespace, null, true)
                        } catch {
                            this.ptyResumeQuarantinedIds.add(access.sessionId)
                            return {
                                type: 'error',
                                message: 'PTY resume failed and cleanup metadata could not be cleared',
                                code: 'resume_failed',
                                rollbackSafe: false,
                            }
                        }
                    }
                    const message = flavor === 'pi'
                        ? readyResult === 'ended'
                            ? 'Pi session ended before native resume completed'
                            : 'Pi session failed to become native-ready'
                        : resumedStartingMode === 'pty'
                            ? readyResult === 'ended'
                                ? 'Session ended before the agent PTY became ready'
                                : 'Session failed to become ready'
                        : readyResult === 'ended'
                            ? 'Session ended before Cursor ACP load completed'
                            : 'Session failed to become ready'
                    return { type: 'error', message, code: 'resume_failed' }
                }
            }

            if (spawnResult.sessionId !== access.sessionId) {
                const oldSession = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                if (oldSession) {
                    try {
                        // Enumeration cleanup for the deleted old row fires via
                        // the onSessionMergedAway hook wired in the constructor.
                        await this.sessionCache.mergeSessions(access.sessionId, spawnResult.sessionId, namespace)
                    } catch (error) {
                        const message = error instanceof Error ? error.message : 'Failed to merge resumed session'
                        return { type: 'error', message, code: 'resume_failed' }
                    }
                }
            }

            this.sessionCache.markSessionActive(spawnResult.sessionId)
            piResumeSucceeded = true
            if (requiresPiNativeReady) await this.writePiResumeAttempt(access.sessionId, namespace, null)
            if (resumedStartingMode === 'pty') {
                try {
                    await this.writePtyResumeAttempt(access.sessionId, namespace, null)
                    this.ptyResumeQuarantinedIds.delete(access.sessionId)
                    ptyResumeSucceeded = true
                } catch {
                    this.ptyResumeQuarantinedIds.add(access.sessionId)
                    return {
                        type: 'error',
                        message: 'PTY resumed but cleanup metadata could not be cleared',
                        code: 'resume_failed',
                        rollbackSafe: false,
                    }
                }
            }
            return { type: 'success', sessionId: spawnResult.sessionId }
        } finally {
            if (resumedStartingMode === 'pty') {
                this.ptyResumeInFlightIds.delete(access.sessionId)
                // Do not clear a deliberate fail-closed `resuming` marker left
                // when quarantine write failed or still_alive refused stop —
                // those paths add ptyResumeQuarantinedIds and keep the durable
                // attempt (with archiveSnapshot) as the restart-safe truth.
                if (
                    !ptyResumeSucceeded
                    && !this.ptyResumeQuarantinedIds.has(access.sessionId)
                    && this.sessionCache.getSession(access.sessionId)?.metadata?.ptyResumeAttempt?.state === 'resuming'
                ) {
                    await this.writePtyResumeAttempt(access.sessionId, namespace, null, true).catch(() => {})
                }
            }
            if (requiresPiNativeReady) {
                this.piResumeInFlightIds.delete(access.sessionId)
                if (!piResumeSucceeded && this.sessionCache.getSession(access.sessionId)?.metadata?.piResumeAttempt?.state === 'resuming') {
                    await this.writePiResumeAttempt(access.sessionId, namespace, null, true).catch(() => {})
                }
                if (piResumeSucceeded) {
                    this.triggerDedupIfNeeded(access.sessionId)
                }
            }
        }
    }

    /**
     * Revive an archived session so the web UI can reach it again.
     *
     * Behaviour:
     * - Active session: idempotent no-op (`resumed: false`).
     * - Non-archived inactive session: forwards to `resumeSession` without touching metadata.
     * - Archived session: validates that the agent has enough metadata to resume (Cursor
     *   sessions require a `cursorSessionId` once they have any messages), clears the
     *   archive metadata (`lifecycleState`, `archivedBy`, `archiveReason`), defaults the
     *   Cursor protocol to `stream-json` for pre-#799 sessions, then forwards to
     *   `resumeSession`. The CLI's `sessionFactory` will re-stamp `lifecycleState='running'`
     *   when it boots, so we do not pre-write that here.
     *
     * Failure rollback: if `resumeSession` fails (no machine online, spawn timeout, etc.)
     * the archive snapshot is restored so the operator can retry without losing
     * `archiveReason`/`archivedBy`/`lifecycleState` and the UI still shows the row as
     * archived rather than a dangling inactive non-archived ghost.
     *
     * Returns `incomplete` (HTTP 422 from the route layer) when the agent metadata
     * needed to resume is missing.
     */
    async reopenSession(sessionId: string, namespace: string): Promise<ReopenSessionResult> {
        if (this.archivedForkPending(sessionId, namespace)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        const isPty = this.isPtySession(sessionId, namespace)
        if (!isPty) {
            const existing = this.reopenTails.get(sessionId)
            if (existing) return await existing

            const existingResume = this.resumeTails.get(sessionId)
            if (existingResume) {
                const result = await existingResume
                return result.type === 'error'
                    ? { type: 'error', message: result.message, code: result.code }
                    : { type: 'success', sessionId: result.sessionId, resumed: true }
            }
        }

        if (this.historyActionsInFlight.has(sessionId)) {
            return { type: 'error', message: 'Archived fork is in progress; retry the fork before reopening', code: 'resume_failed' }
        }
        this.historyActionsInFlight.add(sessionId)
        const promise = (async () => {
            try {
                return await this.reopenSessionUnlocked(sessionId, namespace)
            } finally {
                this.historyActionsInFlight.delete(sessionId)
                this.reopenTails.delete(sessionId)
            }
        })()
        if (!isPty) {
            this.reopenTails.set(sessionId, promise)
        }
        return await promise
    }

    private async reopenSessionUnlocked(sessionId: string, namespace: string): Promise<ReopenSessionResult> {
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        let session = access.session
        if (session.metadata?.codexResumePending) {
            const result = await this.resumeSessionUnlocked(sessionId, namespace)
            return result.type === 'error' ? result : { type: 'success', sessionId: result.sessionId, resumed: true }
        }
        if (await this.recoverInactiveReservedClear(session, namespace)) {
            session = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? session
        }
        let metadata = session.metadata
        const isPtyResume =
            (session.agentState as { startingMode?: 'local' | 'remote' | 'pty' } | null)?.startingMode === 'pty'
        if (isPtyResume && this.ptyResumeInFlightIds.has(access.sessionId)) {
            return { type: 'error', message: 'PTY resume is already in progress', code: 'resume_failed' }
        }

        if (
            this.ptyResumeQuarantinedIds.has(access.sessionId)
            && !metadata?.ptyResumeAttempt
        ) {
            return { type: 'error', message: 'PTY resume cleanup is incomplete', code: 'resume_failed' }
        }
        if (metadata?.ptyResumeAttempt) {
            const reconciled = await this.reconcilePersistedPtyResumeAttempt(session)
            if (!reconciled) {
                return {
                    type: 'error',
                    message: 'PTY resume timed out and the child is still active',
                    code: 'resume_failed',
                }
            }
            this.ptyResumeQuarantinedIds.delete(access.sessionId)
            session = this.sessionCache.getSessionByNamespace(access.sessionId, namespace) ?? session
            metadata = session.metadata
        }

        if (this.isOpenCodeClearSource(session)) {
            return {
                type: 'error',
                message: 'This OpenCode session was replaced by /clear',
                code: 'resume_unavailable'
            }
        }

        if (metadata?.flavor === 'pi' && this.isPiResumeBlocked(access.sessionId)) {
            if (session.active) {
                return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
            }
            if (metadata.piResumeAttempt && !this.piResumeInFlightIds.has(access.sessionId)) {
                const reconciled = await this.reconcilePersistedPiResumeAttempt(session)
                return {
                    type: 'error',
                    message: reconciled
                        ? 'Previous Pi resume attempt was cleaned up; retry'
                        : 'Pi resume is already in progress',
                    code: 'resume_failed'
                }
            }
            return { type: 'error', message: 'Pi resume is already in progress', code: 'resume_failed' }
        }

        if (session.active) {
            return { type: 'success', sessionId: access.sessionId, resumed: false }
        }

        const isArchived = metadata?.lifecycleState === 'archived'

        if (isArchived && metadata) {
            if (metadata.flavor === 'cursor' && !metadata.cursorSessionId) {
                const hasMessages = this.store.messages.getFirstMessages(access.sessionId, 1).length > 0
                if (hasMessages) {
                    return {
                        type: 'incomplete',
                        message: 'Cursor session id is missing from metadata; reopen requires the original cursor chat id',
                        missing: ['cursorSessionId']
                    }
                }
            }

            const archiveSnapshot = {
                lifecycleState: metadata.lifecycleState,
                archivedBy: metadata.archivedBy,
                archiveReason: metadata.archiveReason,
                lifecycleStateSince: metadata.lifecycleStateSince
            }

            // #1911 M1: clear runs inside resumeSession immediately before spawn
            // (after Pi/PTY attempt rows capture archiveSnapshot). Hub restart
            // between clear and spawn leaves a non-archived inactive row;
            // archiveSnapshot still rolls back on resume failure while alive.
            const resumeResult = await this.resumeSessionUnlocked(access.sessionId, namespace)
            if (resumeResult.type === 'error') {
                // Never restore archived metadata over a live Pi child. A live
                // row blocks retry by itself and must remain visible as active.
                const current = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)
                if (resumeResult.rollbackSafe !== false && !current?.active) {
                    try {
                        await this.sessionCache.restoreSessionArchiveMetadata(access.sessionId, archiveSnapshot)
                    } catch {
                        // Swallow restore failures - the resume error is the more important signal.
                    }
                }
                return resumeResult
            }

            const after = this.sessionCache.getSessionByNamespace(access.sessionId, namespace)?.metadata
            const cursorSessionProtocol = after?.flavor === 'cursor'
                && (after.cursorSessionProtocol === 'acp' || after.cursorSessionProtocol === 'stream-json')
                ? after.cursorSessionProtocol
                : undefined

            return {
                type: 'success',
                sessionId: resumeResult.sessionId,
                resumed: true,
                ...(cursorSessionProtocol ? { cursorSessionProtocol } : {})
            }
        }

        // Not active and not archived (e.g. brand-new session that has not yet connected,
        // or one that ended without writing archive metadata). Forward to resume so the
        // operator still gets one-click revival.
        const resumeResult = await this.resumeSessionUnlocked(access.sessionId, namespace)
        if (resumeResult.type === 'error') {
            return resumeResult
        }

        return { type: 'success', sessionId: resumeResult.sessionId, resumed: true }
    }

    async handoffSessionToLocal(sessionId: string, namespace: string): Promise<LocalHandoffResult> {
        if (this.openCodeRewindPending(sessionId)) throw new Error('OpenCode rewind requires reconciliation')
        const access = this.sessionCache.resolveSessionAccess(sessionId, namespace)
        if (!access.ok) {
            return {
                type: 'error',
                message: access.reason === 'access-denied' ? 'Session access denied' : 'Session not found',
                code: access.reason === 'access-denied' ? 'access_denied' : 'session_not_found'
            }
        }

        if (access.session.metadata?.capabilities?.concurrentClients) {
            return { type: 'error', message: 'Shared sessions attach without handoff', code: 'control_mode_not_applicable' }
        }
        if (!access.session.active) {
            return { type: 'success' }
        }

        if (access.session.agentState?.controlledByUser === true && !access.session.metadata?.capabilities?.concurrentClients) {
            return {
                type: 'error',
                message: 'Session is already controlled by a local terminal',
                code: 'already_local'
            }
        }

        try {
            await this.rpcGateway.handoffSessionToLocal(access.sessionId)
        } catch (error) {
            return {
                type: 'error',
                message: error instanceof Error ? error.message : String(error),
                code: 'handoff_failed'
            }
        }

        const inactive = await this.waitForSessionInactive(access.sessionId)
        if (!inactive) {
            return {
                type: 'error',
                message: 'Timed out waiting for remote session to hand off',
                code: 'handoff_failed'
            }
        }

        return { type: 'success' }
    }

    private recoverClaudeSessionIdFromMessages(sessionId: string, namespace: string, field: NativeSessionIdField): string | null {
        const messages = this.messageService.getMessages(sessionId, 200)
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            // /clear emits this event and then drops metadata.claudeSessionId.
            // Walking past it would resurrect the discarded transcript (#1933).
            if (this.isCodexContextResetMessage(messages[i].content)) return null

            const found = this.extractClaudeSessionId(messages[i].content)
            if (!found) continue

            return this.persistRecoveredAgentSessionId(sessionId, namespace, field, found)
        }
        return null
    }

    private hasClaudeContextResetWithoutNativeId(session: Session): boolean {
        if (this.resolveFlavor(session) !== 'claude') return false
        if (getNativeSessionId(session.metadata, 'claude') !== undefined) return false
        const messages = this.messageService.getMessages(session.id, 200)
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (this.isCodexContextResetMessage(messages[i].content)) return true
            if (this.extractClaudeSessionId(messages[i].content)) return false
        }
        return false
    }

    private recoverCodexSessionIdFromMessages(sessionId: string, namespace: string, field: NativeSessionIdField): string | null {
        const messages = this.messageService.getMessages(sessionId, 200)
        for (let i = messages.length - 1; i >= 0; i -= 1) {
            const content = messages[i].content
            if (this.isCodexContextResetMessage(content)) return null

            const found = this.extractCodexParentThreadId(content)
            if (!found) continue

            return this.persistRecoveredAgentSessionId(sessionId, namespace, field, found)
        }
        return null
    }

    private isCodexContextResetMessage(value: unknown): boolean {
        const message = asRecord(value)
        const content = asRecord(message?.content)
        const event = asRecord(content?.data)
        return message?.role === 'agent'
            && content?.type === 'event'
            && event?.type === 'message'
            && event.message === 'Context was reset'
    }

    private extractCodexParentThreadId(value: unknown): string | null {
        const message = asRecord(value)
        const content = asRecord(message?.content)
        const event = asRecord(content?.data)
        if (message?.role !== 'agent' || content?.type !== 'codex' || !event) {
            return null
        }

        const scope = asRecord(event.scope)
        const roles = [event.scope_role, event.scopeRole, scope?.role]
            .filter((role) => role !== undefined)
        if (roles.length === 0 || roles.some((role) => role !== 'parent')) {
            return null
        }

        const threadIds: string[] = []
        for (const threadId of [event.thread_id, event.threadId, scope?.thread_id, scope?.threadId]) {
            if (threadId === undefined) continue

            const normalized = this.normalizeAgentSessionId(threadId)
            if (!normalized) return null
            threadIds.push(normalized)
        }
        const uniqueThreadIds = [...new Set(threadIds)]
        return uniqueThreadIds.length === 1 ? uniqueThreadIds[0] : null
    }

    private extractClaudeSessionId(value: unknown): string | null {
        if (!value || typeof value !== 'object') {
            return null
        }

        const obj = value as Record<string, unknown>
        const direct = this.normalizeAgentSessionId(obj.session_id) ?? this.normalizeAgentSessionId(obj.sessionId)
        if (direct) {
            return direct
        }

        const content = obj.content
        if (content && typeof content === 'object') {
            const found = this.extractClaudeSessionId(content)
            if (found) return found
        }

        const data = obj.data
        if (data && typeof data === 'object') {
            const found = this.extractClaudeSessionId(data)
            if (found) return found
        }

        return null
    }

    private normalizeAgentSessionId(value: unknown): string | null {
        if (typeof value !== 'string') {
            return null
        }
        const trimmed = value.trim()
        return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)
            ? trimmed
            : null
    }

    private persistRecoveredAgentSessionId(
        sessionId: string,
        namespace: string,
        field: NativeSessionIdField,
        agentSessionId: string
    ): string {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const latest = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!latest?.metadata) return agentSessionId

            const existingAgentSessionId = latest.metadata[field]
            if (typeof existingAgentSessionId === 'string') {
                return existingAgentSessionId
            }

            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                { ...latest.metadata, [field]: agentSessionId },
                latest.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return agentSessionId
            }
            if (result.result !== 'version-mismatch') {
                return agentSessionId
            }

            this.sessionCache.refreshSession(sessionId)
            const refreshed = this.sessionCache.getSessionByNamespace(sessionId, namespace)
            const authoritativeAgentSessionId = refreshed?.metadata?.[field]
            if (typeof authoritativeAgentSessionId === 'string') {
                return authoritativeAgentSessionId
            }
        }
        return agentSessionId
    }

    private hasSameAgentSessionIds(
        prev: Session['metadata'] | null,
        next: NonNullable<Session['metadata']>
    ): boolean {
        // Compare the identity dedup would match on, not raw fields: a patch
        // that only records the missing machine of a machine-scoped row, or
        // changes its runtime binding, makes it match different rows.
        const prevDsh = prev ? resolveConfirmedDshIdentity(prev) : null
        const nextDsh = resolveConfirmedDshIdentity(next)
        return prevDsh?.machineId === nextDsh?.machineId
            && prevDsh?.sessionId === nextDsh?.sessionId
            && isSameNativeIdDedupIdentity(resolveNativeIdDedupIdentity(prev), resolveNativeIdDedupIdentity(next))
    }

    private canRunCursorDedup(session: Session): boolean {
        if (this.piResumeInFlightIds.has(session.id) || this.piResumeQuarantinedIds.has(session.id)) return false
        if (session.metadata?.piResumeAttempt) return false
        if (this.sessionCache.getSessions().some((candidate) => candidate.metadata?.piResumeAttempt?.childSessionId === session.id)) return false
        const piSessionId = session.metadata?.piSessionId
        if (piSessionId && this.sessionCache.getSessions().some((candidate) =>
            candidate.id !== session.id
            && candidate.namespace === session.namespace
            && candidate.metadata?.piResumeAttempt !== undefined
            && candidate.metadata.piSessionId === piSessionId
        )) return false
        if (session.metadata?.flavor !== 'cursor') {
            return true
        }
        if (session.metadata?.cursorSessionProtocol !== 'acp') {
            return true
        }
        return this.sessionReadyIds.has(session.id)
    }

    private async terminateInPlacePiResume(
        machineId: string,
        sessionId: string,
        namespace: string
    ): Promise<boolean> {
        const existingAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(sessionId, namespace, {
            ...existingAttempt,
            state: 'terminating',
            machineId,
            startedAt: Date.now(),
        })
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.stopResumeChild(machineId, sessionId)
        } catch {
            status = 'still_alive'
        }

        await new Promise((resolve) => setTimeout(resolve, 0))
        const session = this.sessionCache.refreshSession(sessionId) ?? this.sessionCache.getSession(sessionId)
        const attemptClearedByEnd = session?.metadata?.piResumeAttempt === undefined
        if (status === 'still_alive' || status === 'unknown') {
            if (attemptClearedByEnd) return true
            return false
        }
        if (session?.active) this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'error' })
        await this.writePiResumeAttempt(sessionId, namespace, null, true).catch(() => {})
        return true
    }

    private async terminateUnexpectedPiTemp(
        machineId: string,
        sessionId: string,
        originalSessionId: string,
        namespace: string
    ): Promise<boolean> {
        this.piUnexpectedTempOriginalIds.set(sessionId, originalSessionId)
        const existingAttempt = this.sessionCache.getSession(originalSessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(originalSessionId, namespace, {
            ...existingAttempt,
            state: 'terminating',
            machineId,
            startedAt: Date.now(),
            childSessionId: sessionId,
        })
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.stopResumeChild(machineId, sessionId)
        } catch {
            status = 'still_alive'
        }

        await new Promise((resolve) => setTimeout(resolve, 0))
        const session = this.sessionCache.refreshSession(sessionId) ?? this.sessionCache.getSession(sessionId)
        const original = this.sessionCache.refreshSession(originalSessionId) ?? this.sessionCache.getSession(originalSessionId)
        const attemptClearedByEnd = original?.metadata?.piResumeAttempt === undefined
        if ((status === 'still_alive' || status === 'unknown') && !attemptClearedByEnd) {
            await this.writePiResumeAttempt(originalSessionId, namespace, {
                ...existingAttempt,
                state: 'quarantined',
                machineId,
                startedAt: Date.now(),
                childSessionId: sessionId,
            })
            return false
        }
        if (session?.active) this.handleSessionEnd({ sid: sessionId, time: Date.now(), reason: 'error' })
        const remaining = this.sessionCache.getSession(sessionId)
        if (remaining && !remaining.active) {
            await this.sessionCache.deleteSession(sessionId)
            this.releaseSessionEnumerations(sessionId)
        }
        this.piUnexpectedTempOriginalIds.delete(sessionId)
        await this.writePiResumeAttempt(originalSessionId, namespace, null, true).catch(() => {})
        return true
    }

    private async quarantinePiResume(sessionId: string, namespace: string, machineId: string): Promise<void> {
        this.piResumeQuarantinedIds.add(sessionId)
        const existingAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        await this.writePiResumeAttempt(sessionId, namespace, {
            ...existingAttempt,
            state: 'quarantined',
            machineId,
            startedAt: Date.now(),
        })
    }

    private isPiResumeBlocked(sessionId: string): boolean {
        const metadataAttempt = this.sessionCache.getSession(sessionId)?.metadata?.piResumeAttempt
        return this.piResumeInFlightIds.has(sessionId)
            || this.piResumeQuarantinedIds.has(sessionId)
            || metadataAttempt !== undefined
            || [...this.piUnexpectedTempOriginalIds.values()].includes(sessionId)
    }

    private async writePiResumeAttempt(
        sessionId: string,
        namespace: string,
        attempt: PiResumeAttempt | null,
        restoreArchive = false
    ): Promise<void> {
        for (let i = 0; i < 5; i += 1) {
            const current = this.sessionCache.getSessionByNamespace(sessionId, namespace) ?? this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata) return
            const next = { ...current.metadata }
            if (attempt) next.piResumeAttempt = attempt
            else {
                const snapshot = current.metadata.piResumeAttempt?.archiveSnapshot
                delete next.piResumeAttempt
                if (restoreArchive && snapshot) {
                    if (snapshot.lifecycleState === undefined) delete next.lifecycleState
                    else next.lifecycleState = snapshot.lifecycleState
                    if (snapshot.lifecycleStateSince === undefined) delete next.lifecycleStateSince
                    else next.lifecycleStateSince = snapshot.lifecycleStateSince
                    if (snapshot.archivedBy === undefined) delete next.archivedBy
                    else next.archivedBy = snapshot.archivedBy
                    if (snapshot.archiveReason === undefined) delete next.archiveReason
                    else next.archiveReason = snapshot.archiveReason
                }
            }
            const result = this.store.sessions.updateSessionMetadata(sessionId, next, current.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') throw new Error('Failed to update Pi resume attempt')
            this.sessionCache.refreshSession(sessionId)
        }
        throw new Error('Pi resume attempt metadata was modified concurrently')
    }

    private async clearPiAttemptForEndedSession(endedSessionId: string, restoreArchive: boolean): Promise<void> {
        const ended = this.sessionCache.getSession(endedSessionId)
        if (ended?.metadata?.piResumeAttempt) {
            await this.writePiResumeAttempt(endedSessionId, ended.namespace, null, restoreArchive).catch(() => {})
            return
        }
        for (const session of this.sessionCache.getSessions()) {
            if (session.metadata?.piResumeAttempt?.childSessionId === endedSessionId) {
                await this.writePiResumeAttempt(session.id, session.namespace, null, true).catch(() => {})
            }
        }
    }

    private async writePtyResumeAttempt(
        sessionId: string,
        namespace: string,
        attempt: PtyResumeAttempt | null,
        restoreArchive = false
    ): Promise<void> {
        for (let i = 0; i < 5; i += 1) {
            const current = this.sessionCache.getSessionByNamespace(sessionId, namespace)
                ?? this.sessionCache.refreshSession(sessionId)
            if (!current?.metadata) throw new Error('PTY resume attempt session metadata is unavailable')
            const next = { ...current.metadata }
            if (attempt) next.ptyResumeAttempt = attempt
            else {
                const snapshot = current.metadata.ptyResumeAttempt?.archiveSnapshot
                delete next.ptyResumeAttempt
                if (restoreArchive && snapshot) {
                    if (snapshot.lifecycleState === undefined) delete next.lifecycleState
                    else next.lifecycleState = snapshot.lifecycleState
                    if (snapshot.lifecycleStateSince === undefined) delete next.lifecycleStateSince
                    else next.lifecycleStateSince = snapshot.lifecycleStateSince
                    if (snapshot.archivedBy === undefined) delete next.archivedBy
                    else next.archivedBy = snapshot.archivedBy
                    if (snapshot.archiveReason === undefined) delete next.archiveReason
                    else next.archiveReason = snapshot.archiveReason
                }
            }
            const result = this.store.sessions.updateSessionMetadata(
                sessionId,
                next,
                current.metadataVersion,
                namespace,
                { touchUpdatedAt: false }
            )
            if (result.result === 'success') {
                this.sessionCache.refreshSession(sessionId)
                return
            }
            if (result.result !== 'version-mismatch') throw new Error('Failed to update PTY resume attempt')
            this.sessionCache.refreshSession(sessionId)
        }
        throw new Error('PTY resume attempt metadata was modified concurrently')
    }

    private async reconcilePersistedPtyResumeAttempt(session: Session): Promise<boolean> {
        const attempt = session.metadata?.ptyResumeAttempt
        if (!attempt) return true
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.stopResumeChild(attempt.machineId, session.id)
        } catch {
            return false
        }
        if (status === 'still_alive' || status === 'unknown') return false

        const current = this.sessionCache.getSession(session.id)
        if (current?.active) {
            this.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'error' })
        }
        try {
            // Restore archive from the attempt snapshot when cleaning a failed
            // resume (clear-before-spawn already dropped live archive fields).
            await this.writePtyResumeAttempt(session.id, session.namespace, null, true)
            this.ptyResumeQuarantinedIds.delete(session.id)
            return true
        } catch {
            this.ptyResumeQuarantinedIds.add(session.id)
            return false
        }
    }

    private async reconcilePersistedPiResumeAttempt(session: Session): Promise<boolean> {
        const attempt = session.metadata?.piResumeAttempt
        if (!attempt) return true
        const childSessionId = attempt.childSessionId ?? session.id
        let status: 'stopped' | 'already_gone' | 'still_alive' | 'unknown'
        try {
            status = await this.stopResumeChild(attempt.machineId, childSessionId)
        } catch {
            return false
        }
        if (status === 'still_alive' || status === 'unknown') return false

        const child = this.sessionCache.getSession(childSessionId)
        if (child?.active) this.handleSessionEnd({ sid: childSessionId, time: Date.now(), reason: 'error' })
        if (childSessionId !== session.id) {
            const remaining = this.sessionCache.getSession(childSessionId)
            if (remaining && !remaining.active) {
                await this.sessionCache.deleteSession(childSessionId)
                this.releaseSessionEnumerations(childSessionId)
            }
        }
        await this.writePiResumeAttempt(session.id, session.namespace, null, true)
        this.piResumeQuarantinedIds.delete(session.id)
        this.piUnexpectedTempOriginalIds.delete(childSessionId)
        return true
    }

    private recordPromptTitle(sessionId: string, content: unknown): void {
        const metadata = this.sessionCache.getSession(sessionId)?.metadata
        if (!metadata || metadata.name?.trim() || metadata.summary?.text?.trim() || metadata.promptTitle) return
        const title = createPromptTitle(content)
        if (!title) return
        try {
            this.sessionCache.updatePromptTitle(sessionId, title)
        } catch {
            // A display-only title must never interrupt message delivery.
        }
    }

    private triggerDedupIfNeeded(sessionId: string): void {
        const session = this.sessionCache.getSession(sessionId)
        if (session?.metadata) {
            // DSH dedup starts only from the confirmed publish in
            // session-updated. Keepalive, end and expiry must not collapse a
            // row before ACP has confirmed its native id.
            if (getNativeIdDedupPolicy(session.metadata.flavor) === 'confirmed-dsh') return
            if (!this.canRunCursorDedup(session)) {
                return
            }
            void this.sessionCache.deduplicateByAgentSessionId(sessionId).catch(() => {
                // best-effort: web-side safety net hides remaining duplicates
            })
        }
    }

    async waitForSessionActive(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            const session = this.getSession(sessionId)
            if (session?.active) {
                return true
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    async waitForSessionReady(sessionId: string, timeoutMs: number = 60_000): Promise<'ready' | 'ended' | 'timeout'> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            if (this.sessionReadyIds.has(sessionId)) {
                return 'ready'
            }
            const session = this.getSession(sessionId)
            if (!session?.active) {
                return 'ended'
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return 'timeout'
    }

    async waitForSessionInactive(sessionId: string, timeoutMs: number = 15_000): Promise<boolean> {
        const start = Date.now()
        while (Date.now() - start < timeoutMs) {
            const session = this.getSession(sessionId)
            if (!session?.active) {
                return true
            }
            await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
    }

    async checkPathsExist(machineId: string, paths: string[]): ReturnType<RpcGateway['checkPathsExist']> {
        return await this.rpcGateway.checkPathsExist(machineId, paths)
    }

    async getAgentAvailability(machineId: string): ReturnType<RpcGateway['getAgentAvailability']> {
        return await this.rpcGateway.getAgentAvailability(machineId)
    }

    async getUsageQuerySettings(machineId: string, agent: UsageQueryAgent): Promise<UsageQuerySettingsResponse> {
        return await this.rpcGateway.getUsageQuerySettings(machineId, agent)
    }

    async saveUsageQuerySettings(
        machineId: string,
        agent: UsageQueryAgent,
        settings: UsageQueryAgentSettings
    ): Promise<UsageQuerySettingsResponse> {
        return await this.rpcGateway.saveUsageQuerySettings(machineId, agent, settings)
    }

    async testUsageQueryTemplate(
        machineId: string,
        agent: UsageQueryAgent,
        template: UsageQueryTemplate
    ): Promise<UsageQueryResult> {
        return await this.rpcGateway.testUsageQueryTemplate(machineId, agent, template)
    }

    async queryUsage(
        machineId: string,
        agent: UsageQueryAgent,
        force = false
    ): Promise<UsageQueryResult> {
        return await this.rpcGateway.queryUsage(machineId, agent, force)
    }

    async getAgentQuotas(machineId: string, options?: { refresh?: boolean }): ReturnType<RpcGateway['getAgentQuotas']> {
        return await this.rpcGateway.getAgentQuotas(machineId, options)
    }

    async listMachineDirectory(machineId: string, path: string, includeHidden?: boolean): Promise<RpcListDirectoryResponse> {
        return await this.rpcGateway.listMachineDirectory(machineId, path, includeHidden)
    }

    async getGitStatus(sessionId: string, cwd?: string): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitStatus(sessionId, cwd)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitStatus(machineId, { cwd: fallbackCwd })
            )
        }
    }

    async getGitDiffNumstat(sessionId: string, options: { cwd?: string; staged?: boolean }): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitDiffNumstat(sessionId, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitDiffNumstat(machineId, {
                    ...options,
                    cwd: fallbackCwd,
                })
            )
        }
    }

    async getGitDiffFile(sessionId: string, options: { cwd?: string; filePath: string; staged?: boolean }): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.getGitDiffFile(sessionId, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.getWorkspaceGitDiffFile(machineId, {
                    ...options,
                    cwd: fallbackCwd,
                })
            )
        }
    }

    async readSessionFile(sessionId: string, path: string, options?: { maxBytes?: number }): Promise<RpcReadFileResponse> {
        try {
            return options === undefined
                ? await this.rpcGateway.readSessionFile(sessionId, path)
                : await this.rpcGateway.readSessionFile(sessionId, path, options)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.readWorkspaceFile(machineId, { cwd, path, ...options })
            )
        }
    }

    async readGeneratedImage(sessionId: string, imageId: string): Promise<RpcGeneratedImageResponse> {
        return await this.rpcGateway.readGeneratedImage(sessionId, imageId)
    }

    async listDirectory(sessionId: string, path: string): Promise<RpcListDirectoryResponse> {
        try {
            return await this.rpcGateway.listDirectory(sessionId, path)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.listWorkspaceDirectory(machineId, { cwd, path })
            )
        }
    }

    async statFiles(sessionId: string, paths: string[], signal?: AbortSignal): Promise<RpcStatFilesResponse> {
        try {
            return await this.rpcGateway.statFiles(sessionId, paths, signal)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd }) =>
                this.rpcGateway.statWorkspaceFiles(machineId, { cwd, paths }, signal)
            )
        }
    }

    async uploadFile(sessionId: string, filename: string, content: string, mimeType: string): Promise<RpcUploadFileResponse> {
        return await this.rpcGateway.uploadFile(sessionId, filename, content, mimeType)
    }

    async initChunkedUpload(sessionId: string, request: InitChunkedUploadRequest): Promise<InitChunkedUploadResponse> {
        return await this.rpcGateway.initChunkedUpload(sessionId, request)
    }

    async uploadFileChunk(sessionId: string, uploadId: string, index: number, content: string): Promise<UploadChunkResponse> {
        return await this.rpcGateway.uploadFileChunk(sessionId, uploadId, index, content)
    }

    async finalizeChunkedUpload(sessionId: string, uploadId: string): Promise<RpcUploadFileResponse> {
        return await this.rpcGateway.finalizeChunkedUpload(sessionId, uploadId)
    }

    async abortChunkedUpload(sessionId: string, uploadId: string): Promise<AbortChunkedUploadResponse> {
        return await this.rpcGateway.abortChunkedUpload(sessionId, uploadId)
    }

    async deleteUploadFile(sessionId: string, path: string): Promise<RpcDeleteUploadResponse> {
        return await this.rpcGateway.deleteUploadFile(sessionId, path)
    }

    async runRipgrep(sessionId: string, args: string[], cwd?: string, fileSearch?: FileSearchOptions, signal?: AbortSignal): Promise<RpcCommandResponse> {
        try {
            return await this.rpcGateway.runRipgrep(sessionId, args, cwd, fileSearch, signal)
        } catch (error) {
            return await this.withInactiveWorkspaceFallback(sessionId, error, ({ machineId, cwd: fallbackCwd }) =>
                this.rpcGateway.runWorkspaceRipgrep(machineId, { args, cwd: fallbackCwd, fileSearch }, signal)
            )
        }
    }

    async listSlashCommands(sessionId: string, agent: string): Promise<SlashCommandsResponse> {
        return await this.slashCommandsEnumeration.get(
            `${sessionId}|${agent}`,
            () => this.rpcGateway.listSlashCommands(sessionId, agent),
            (result) => result.success === true && Array.isArray(result.commands)
        )
    }

    async listSkills(sessionId: string, flavor?: string): Promise<{
        success: boolean
        skills?: Array<{ name: string; description?: string }>
        error?: string
    }> {
        return await this.skillsEnumeration.get(
            `${sessionId}|${flavor ?? ''}`,
            () => this.rpcGateway.listSkills(sessionId, flavor),
            (result) => result.success === true && Array.isArray(result.skills)
        )
    }

    async listAgyModelsForMachine(
        machineId: string,
        options?: { refresh?: boolean }
    ): Promise<RpcListAgyModelsResponse> {
        // An explicit refresh must actually hit the engine; bypass the cache
        // entirely. `machine-agy-models-changed` invalidates the entry via
        // handleRealtimeEvent so plain fetches revalidate too.
        if (options?.refresh === true) {
            return await this.rpcGateway.listAgyModelsForMachine(machineId, options)
        }
        return await this.modelListCache.get(
            `${machineId}|agy-models`,
            () => this.rpcGateway.listAgyModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListAgyModelsResponse
    }

    async listPiModelsForMachine(machineId: string): Promise<RpcListPiModelsResponse> {
        return await this.modelListCache.get(
            `${machineId}|pi-models`,
            () => this.rpcGateway.listPiModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListPiModelsResponse
    }

    async listPiModelsForSession(sessionId: string): Promise<RpcListPiModelsResponse> {
        return await this.modelListCache.get(
            `${sessionId}|pi-models`,
            () => this.rpcGateway.listPiModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListPiModelsResponse
    }

    async listClaudeModelsForMachine(machineId: string): Promise<RpcListClaudeModelsResponse> {
        return await this.modelListCache.get(
            `${machineId}|claude-models`,
            () => this.rpcGateway.listClaudeModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListClaudeModelsResponse
    }

    async listCodexModelsForMachine(machineId: string): Promise<RpcListCodexModelsResponse> {
        return await this.rpcGateway.listCodexModelsForMachine(machineId)
    }

    async listOpencodeModelVariantsForMachine(machineId: string, cwd?: string | null): Promise<RpcListOpencodeModelVariantsResponse> {
        return await this.rpcGateway.listOpencodeModelVariantsForMachine(machineId, cwd)
    }

    async listCodexModelsForSession(sessionId: string): Promise<RpcListCodexModelsResponse> {
        return await this.rpcGateway.listCodexModelsForSession(sessionId)
    }

    async listCodexSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]) {
        return await this.rpcGateway.listCodexSessionsForMachine(machineId, cwd, sessionIds)
    }

    async listPiSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListPiSessionsResponse> {
        return await this.rpcGateway.listPiSessionsForMachine(machineId, cwd, sessionIds)
    }

    async listOpencodeSessionsForMachine(machineId: string, cwd?: string | null, sessionIds?: string[]): Promise<RpcListOpencodeSessionsResponse> {
        return await this.rpcGateway.listOpencodeSessionsForMachine(machineId, cwd, sessionIds)
    }

    async archiveCodexSessionForMachine(machineId: string, sessionId: string): Promise<RpcArchiveCodexSessionResponse> {
        return await this.rpcGateway.archiveCodexSessionForMachine(machineId, sessionId)
    }

    async listLocalSessionsForMachine(machineId: string, params: {
        flavor: LocalSessionFlavor
        cwd?: string | null
        sessionIds?: string[] | null
    }): Promise<ListLocalSessionsRpcResponse> {
        return await this.rpcGateway.listLocalSessionsForMachine(machineId, params)
    }

    async prepareCursorImportForMachine(
        machineId: string,
        uuid: string,
        workspacePath?: string | null
    ) {
        return await this.rpcGateway.prepareCursorImportForMachine(machineId, uuid, workspacePath)
    }

    async listCursorModelsForSession(sessionId: string): Promise<RpcListCursorModelsResponse> {
        return await this.rpcGateway.listCursorModelsForSession(sessionId)
    }

    async listCursorModelsForMachine(machineId: string): Promise<RpcListCursorModelsResponse> {
        return await this.rpcGateway.listCursorModelsForMachine(machineId)
    }

    async listOpencodeModelsForSession(sessionId: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.rpcGateway.listOpencodeModelsForSession(sessionId)
    }

    async listOpencodeModelsForCwd(machineId: string, cwd: string): Promise<RpcListOpencodeModelsResponse> {
        return await this.rpcGateway.listOpencodeModelsForCwd(machineId, cwd)
    }

    async listGrokModelsForCwd(machineId: string, cwd: string): Promise<RpcListGrokModelsResponse> {
        return await this.rpcGateway.listGrokModelsForCwd(machineId, cwd)
    }

    async listGrokModelsForSession(sessionId: string): Promise<RpcListGrokModelsResponse> {
        return await this.rpcGateway.listGrokModelsForSession(sessionId)
    }

    async listDshModelsForMachine(machineId: string): Promise<RpcListDshModelsResponse> {
        return await this.modelListCache.get(
            `${machineId}|dsh-models`,
            () => this.rpcGateway.listDshModelsForMachine(machineId),
            SyncEngine.modelListCacheable
        ) as RpcListDshModelsResponse
    }

    async listDshModelsForSession(sessionId: string): Promise<RpcListDshModelsResponse> {
        return await this.modelListCache.get(
            `${sessionId}|dsh-models`,
            () => this.rpcGateway.listDshModelsForSession(sessionId),
            SyncEngine.modelListCacheable
        ) as RpcListDshModelsResponse
    }

    async listGrokReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListGrokReasoningEffortOptionsResponse> {
        return await this.rpcGateway.listGrokReasoningEffortOptionsForSession(sessionId)
    }

    async listCopilotModelsForCwd(machineId: string, cwd: string): Promise<RpcListCopilotModelsResponse> {
        return await this.rpcGateway.listCopilotModelsForCwd(machineId, cwd)
    }

    async listCopilotReasoningEffortOptionsForSession(sessionId: string): Promise<CopilotReasoningEffortResponse> {
        return await this.rpcGateway.listCopilotReasoningEffortOptionsForSession(sessionId)
    }

    async listCopilotModelsForSession(sessionId: string): Promise<RpcListCopilotModelsResponse> {
        return await this.rpcGateway.listCopilotModelsForSession(sessionId)
    }

    async listKimiModelsForCwd(machineId: string, cwd: string): Promise<RpcListKimiModelsResponse> {
        return await this.rpcGateway.listKimiModelsForCwd(machineId, cwd)
    }

    async listKimiReasoningEffortOptionsForSession(sessionId: string): Promise<KimiReasoningEffortResponse> {
        return await this.rpcGateway.listKimiReasoningEffortOptionsForSession(sessionId)
    }

    async listKimiModelsForSession(sessionId: string): Promise<RpcListKimiModelsResponse> {
        return await this.rpcGateway.listKimiModelsForSession(sessionId)
    }

    /** Generic Pi RPC — delegates to rpcGateway.callPiRpc. */
    async callPiRpc<T = unknown>(sessionId: string, method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
        return await this.rpcGateway.callPiRpc<T>(sessionId, method, params, timeoutMs)
    }

    async listOpencodeReasoningEffortOptionsForSession(sessionId: string): Promise<RpcListOpencodeReasoningEffortOptionsResponse> {
        return await this.rpcGateway.listOpencodeReasoningEffortOptionsForSession(sessionId)
    }
}
