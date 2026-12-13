package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/**
 * Session-list row returned by `GET /api/sessions` (`SessionSummary`,
 * `shared/src/sessionSummary.ts`). Hub-computed projection of [Session]:
 * carries the version watermarks so list caches can gate structured SSE
 * patches without a detail query.
 */
@Serializable
data class SessionSummary(
    val id: String,
    val active: Boolean = false,
    val thinking: Boolean = false,
    val activeAt: Long = 0,
    val updatedAt: Long = 0,
    val createdAt: Long? = null,
    val lastUserMessageAt: Long? = null,
    /** Hub: this session has conversation content (list hides fresh "new session" stubs). */
    val hasConversationContent: Boolean = false,
    val pinned: Boolean? = null,
    val globalPinned: Boolean? = null,
    val metadata: SessionSummaryMetadata? = null,
    val metadataVersion: Long = 0,
    val agentStateVersion: Long = 0,
    val todosUpdatedAt: Long = 0,
    val todoProgress: TodoProgress? = null,
    /** Authoritative total — may exceed `pendingRequests.size` (capped at 5). */
    val pendingRequestsCount: Int = 0,
    /** `'permission'` / `'input'`, deduplicated. */
    val pendingRequestKinds: List<String> = emptyList(),
    /** Capped (≤ 5), oldest-first slice for per-row hover copy. */
    val pendingRequests: List<PendingRequest> = emptyList(),
    val backgroundTaskCount: Int = 0,
    /**
     * Hub-derived: a tool call in the transcript tail started and never
     * settled — the agent is demonstrably working though `thinking` is false
     * and no background task is declared. Absent on older hubs.
     */
    val derivedToolWork: Boolean? = null,
    val futureScheduledMessageCount: Int = 0,
    /** Epoch ms of the soonest uninvoked future scheduled message, or null. */
    val nextScheduledAt: Long? = null,
    /** Repeat / queue tasks the hub runs for this session on its own (`activeTaskCount`). */
    val activeTaskCount: Int = 0,
    /** Epoch ms of the earliest next run among those tasks, or null. */
    val nextTaskRunAt: Long? = null,
    /** Primary session-attached job (tiann/hapi#1404), or null. */
    val attachedJob: AttachedJob? = null,
    /** Watermark for versioned `attachedJob` patches; absent (older hub) gates as 0. */
    val attachedJobUpdatedAt: Long = 0,
    /**
     * The hub's own verdict on [attachedJob] — `live|stale|none`
     * ([AttachedJobPrimaryState]) — sent only to a listing that asked for it
     * (`GET /api/sessions?jobStates=true`). Read it through [jobState] and
     * never re-derive it: `shared/src/sessionJobs.ts` is the one rule, this
     * key is that rule's *answer*, and a client's only job with it is to age
     * it on the hub's clock (2026-12-11 audit, A).
     *
     * Null means the hub sent none: an older hub, a request that did not opt
     * in, or a row whose projection an SSE patch has just replaced (a verdict
     * describes the projection it came with, so replacing that projection
     * drops the verdict with it — `SummaryPatching.applySessionSummaryPatch`).
     */
    val attachedJobState: String? = null,
    /**
     * The hub-clock instant [attachedJobState] `live` stops holding: the
     * newest running heartbeat plus `ATTACHED_JOB_STALE_MS`, as
     * `attachedJobLiveUntil` computes it. Null unless the verdict is `live`.
     *
     * An instant, not a rule: comparing the hub's clock against it is the
     * whole of what a client may do with the answer — no window, no heartbeat
     * arithmetic, no device clock.
     */
    val attachedJobLiveUntil: Long? = null,
    val model: String? = null,
    val modelReasoningEffort: String? = null,
    val effort: String? = null,
    val contentRevision: Long? = null,
    val readState: SessionReadState? = null,
)

/** `SessionSummaryMetadata` — list-sized metadata projection. */
@Serializable
data class SessionSummaryMetadata(
    val name: String? = null,
    /** `metadata.titleLocked` — the rename dialog's padlock reads it off the list row (web `s.metadata?.titleLocked === true`). */
    val titleLocked: Boolean? = null,
    val path: String,
    val machineId: String? = null,
    /** Summary text only — no `updatedAt` in the list projection. */
    val summary: SummaryText? = null,
    /**
     * `metadata.promptTitle`: the title the hub makes out of the first prompt —
     * the list row's title when the agent never named the session (web
     * `getSessionTitle` reads it between `summary` and `path`).
     */
    val promptTitle: String? = null,
    val flavor: String? = null,
    val worktree: WorktreeMetadata? = null,
    val agentSessionId: String? = null,
    /** Raw native id identity the hub deduplicates this row by; absent for Kimi, DSH and rows without an id. */
    val nativeIdDedup: NativeIdDedupIdentity? = null,
    val lifecycleState: String? = null,
    val hapiMcpUrl: String? = null,
    /** Hub-owned: when a Codex session was imported; the list row's time reads from it. */
    val codexImportedAt: Long? = null,
    /** The last model error the agent hit — the list row's amber mark. Gone once acknowledged. */
    val lastModelError: LastModelError? = null,
    /** `metadata.externalRefs`: linked GitHub PRs and cached forge snapshots. */
    val externalRefs: List<GithubPrExternalRef>? = null,
    /** Set when this session was superseded/reopened/migrated into a newer session. */
    val supersededBySessionId: String? = null,
    /** Flattened from full `metadata.capabilities.conversationHistory` by the hub. */
    val conversationHistory: ConversationHistoryCapabilities? = null,
)

/** Web `SessionList`'s row-menu fork modes. A known empty completed prefix differs from an unknown one. */
enum class SessionListForkMode {
    Hidden, Current, LatestCompleted, Archived, Running, NoCompleted;

    val canFork: Boolean get() = this == Current || this == LatestCompleted || this == Archived
}

val SessionSummary.listForkMode: SessionListForkMode
    get() {
        val metadata = metadata ?: return SessionListForkMode.Hidden
        if (metadata.flavor != "codex") return SessionListForkMode.Hidden
        if (!active) {
            return if (metadata.lifecycleState == "archived" && !metadata.agentSessionId.isNullOrBlank() && !metadata.machineId.isNullOrBlank()) {
                SessionListForkMode.Archived
            } else SessionListForkMode.Hidden
        }
        val history = metadata.conversationHistory
        if (history?.forkCurrent != true) return SessionListForkMode.Hidden
        if (!thinking) return SessionListForkMode.Current
        return when (history.forkLatestCompleted) {
            true -> SessionListForkMode.LatestCompleted
            false -> SessionListForkMode.NoCompleted
            null -> SessionListForkMode.Running
        }
    }

/**
 * `MetadataSchema.lastModelError` as the list row reads it (the prompt-sized
 * `lastUserMessage` is left out of the summary). Every field has a default so
 * that a change to the hub's shape can never fail the whole list's decode.
 */
@Serializable
data class LastModelError(
    val eventId: String = "",
    val kind: String = "",
    val transient: Boolean = false,
    val rawSnippet: String = "",
    val atTs: Long = 0,
    val priorAssistantClaimsDone: Boolean = false,
    val bridgedForEventId: String? = null,
    val retriedAndFailed: Boolean? = null,
    val supersededByUserTurn: Boolean? = null,
    val bridgeable: Boolean? = null,
    val acknowledgedAt: Long? = null,
    val notifiedAt: Long? = null,
) {
    /** `getModelErrorUiState` (`web/src/components/ModelErrorBanner.tsx`): null once acknowledged. */
    val uiState: State?
        get() = when {
            acknowledgedAt != null -> null
            retriedAndFailed == true -> State.BRIDGE_FAILED
            bridgedForEventId != null && bridgedForEventId == eventId -> State.RECOVERED
            else -> State.UNRECOVERED
        }

    /** `hasUrgentModelError` — the amber pulse of the list row: unrecovered, or a bridge that failed. Not recovered. */
    val isUrgent: Boolean get() = uiState == State.UNRECOVERED || uiState == State.BRIDGE_FAILED

    enum class State { UNRECOVERED, RECOVERED, BRIDGE_FAILED }
}

@Serializable
data class SummaryText(
    val text: String,
)

@Serializable
data class TodoProgress(
    val completed: Int,
    val total: Int,
)

/**
 * One pending request in the capped summary slice (`PendingRequest`,
 * `shared/src/sessionSummary.ts`).
 */
@Serializable
data class PendingRequest(
    val id: String,
    /** `'permission' | 'input'`. */
    val kind: String,
    val tool: String,
    /** Epoch ms when raised (hub falls back to `session.updatedAt`). */
    val since: Long,
)
