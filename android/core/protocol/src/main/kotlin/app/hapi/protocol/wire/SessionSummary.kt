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
    val active: Boolean,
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
    val futureScheduledMessageCount: Int = 0,
    /** Epoch ms of the soonest uninvoked future scheduled message, or null. */
    val nextScheduledAt: Long? = null,
    /** Primary session-attached job (tiann/hapi#1404), or null. */
    val attachedJob: AttachedJob? = null,
    /** Watermark for versioned `attachedJob` patches; absent (older hub) gates as 0. */
    val attachedJobUpdatedAt: Long = 0,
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
    val path: String,
    val machineId: String? = null,
    /** Summary text only — no `updatedAt` in the list projection. */
    val summary: SummaryText? = null,
    val flavor: String? = null,
    val worktree: WorktreeMetadata? = null,
    val agentSessionId: String? = null,
    /** Raw native id identity the hub deduplicates this row by; absent for Kimi, DSH and rows without an id. */
    val nativeIdDedup: NativeIdDedupIdentity? = null,
    val lifecycleState: String? = null,
    val hapiMcpUrl: String? = null,
    val lastModelError: ModelError? = null,
)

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
