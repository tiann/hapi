package app.hapi.data.api

import app.hapi.protocol.wire.AgentQuotasResponse
import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DeleteUploadResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.GrokReasoningEffortResponse
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.protocol.wire.ForkConversationResponse
import app.hapi.protocol.wire.OpencodeReasoningEffortResponse
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RewindConversationResponse
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SkillsResponse
import app.hapi.protocol.wire.SlashCommandsResponse
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.UploadFileResponse

/**
 * Message-attachment upload seam (B-M3f). Split from [ChatSessionApi] so the
 * composer attachment controller can be tested against a two-method fake.
 */
interface AttachmentUploadApi {
    /**
     * `POST /api/sessions/:id/upload` — JSON + base64 (NOT multipart),
     * ≤ 50 MB decoded → 413. The returned `path` becomes
     * `AttachmentMetadata.path` in the send-message body.
     */
    suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
    ): UploadFileResponse

    /**
     * Progress-reporting overload for slow mobile uplinks. Defaults to
     * delegating to the 4-argument overload so test fakes need not change.
     */
    suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse = uploadFile(sessionId, filename, contentBase64, mimeType)

    /** `POST /api/sessions/:id/upload/delete` — best-effort orphan cleanup. */
    suspend fun deleteUpload(sessionId: String, path: String): DeleteUploadResponse
}

/**
 * The endpoint seam the chat interaction layer (B-M3ab) drives — send /
 * queued-message actions / abort-resume / permission decisions / per-flavor
 * session config. [HapiApi] is the production implementation; ViewModel tests
 * substitute a scripted fake and assert the exact request bodies.
 *
 * Extends [MessagesApi] so one fake covers the window store's transport too,
 * and [AttachmentUploadApi] for the composer attachment flow (B-M3f).
 */
interface ChatSessionApi : MessagesApi, AttachmentUploadApi {
    /** `POST /model-error/bridge|acknowledge`; throws when the hub or the CLI refuses [eventId]. */
    suspend fun resolveModelError(sessionId: String, eventId: String, bridge: Boolean)

    /** Shared root creation; only the initiating client navigates. */
    suspend fun clearConversation(sessionId: String): ResumeSessionResponse

    /** Shared Codex client action, separate from permissions. Never auto-retry an unconfirmed result. */
    suspend fun implementCodexPlan(sessionId: String, planId: String)

    /** `POST /api/sessions/:id/messages` — `{ok:true}`; the row arrives via SSE. */
    suspend fun sendMessage(sessionId: String, message: SendMessageRequest)

    /** `DELETE /api/sessions/:id/messages/:messageId` — `cancelled` or `invoked` (too late). */
    suspend fun cancelMessage(sessionId: String, messageId: String): CancelMessageResponse

    /** `POST /api/sessions/:id/messages/:messageId/retry` — explicit unknown-delivery retry. */
    suspend fun retryIndeterminateMessage(sessionId: String, messageId: String): RetryIndeterminateMessageResponse

    /** `POST /api/sessions/:id/messages/:messageId/steer` — `steered`/`invoked`/`failed`. */
    suspend fun steerMessage(sessionId: String, messageId: String): SteerQueuedMessageResponse

    /** `POST /api/sessions/:id/abort` — active sessions only, confirm-free. */
    suspend fun abortSession(sessionId: String)

    /** `GET /api/features` — hub feature discovery (input translation availability). */
    suspend fun getFeatures(): FeaturesResponse

    /** `GET /api/hub-settings` — hub-wide settings (input-translation default). */
    suspend fun getHubSettings(): HubSettingsResponse

    /** `PATCH /api/sessions/:id {translateInput}` — 400 when enabling without a hub provider. */
    suspend fun setSessionTranslateInput(sessionId: String, enabled: Boolean)

    /** `POST /api/sessions/:id/resume` — the returned id may differ (superseding spawn). */
    suspend fun resumeSession(sessionId: String, permissionMode: String? = null): ResumeSessionResponse

    /**
     * `GET /api/sessions/:id/cursor-chat-store` — runner capability probe for
     * the Cursor reopen gate. Throws (old runner / offline) → callers treat as
     * unknown status: soft-allow reopen with an unverified hint.
     */
    suspend fun getCursorChatStoreStatus(sessionId: String): CursorChatStoreStatus

    /**
     * `POST /api/sessions/:id/fork` (`ForkConversationRequestSchema`).
     * `messageLocalId == null` forks the current conversation head; a value
     * forks at that invoked history boundary. Returns the child session id —
     * the caller navigates to it, the current session is untouched.
     * Errors are HTTP 409 `{error}` (busy / boundary not invoked / …).
     */
    suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String? = null,
    ): ForkConversationResponse

    /**
     * `POST /api/sessions/:id/rewind` (`RewindConversationRequestSchema`) —
     * truncates the session at the invoked [messageLocalId] boundary and
     * emits `messages-invalidated` over SSE. 409 bodies may carry machine
     * [code] `ambiguous_native_boundary` / `ambiguous_native_boundary_fork_safe`.
     */
    suspend fun rewindConversation(sessionId: String, messageLocalId: String): RewindConversationResponse

    /** `POST .../permissions/:rid/approve`; 404 not-pending, 409 `session_inactive`. */
    suspend fun approvePermission(
        sessionId: String,
        requestId: String,
        options: ApprovePermissionRequest = ApprovePermissionRequest(),
    )

    /** `POST .../permissions/:rid/deny` — [decision] is only ever `'abort'` or absent. */
    suspend fun denyPermission(sessionId: String, requestId: String, decision: String? = null)

    /** `POST /api/sessions/:id/permission-mode` — allowed set per flavor. */
    suspend fun setPermissionMode(sessionId: String, mode: String)

    /** `POST /api/sessions/:id/model` — string id, null clears to the agent default. */
    suspend fun setModel(sessionId: String, model: String?)

    /** `POST /api/sessions/:id/effort` (claude, grok, pi) — null clears. */
    suspend fun setEffort(sessionId: String, effort: String?)

    /** `POST /api/sessions/:id/model-reasoning-effort` (codex, opencode) — null clears. */
    suspend fun setModelReasoningEffort(sessionId: String, modelReasoningEffort: String?)

    /**
     * `POST /api/sessions/:id/service-tier` (codex) — `'standard' | 'fast'`
     * only (the hub schema rejects anything else, null included); an explicit
     * `'standard'` persists Fast-off distinctly from an untouched session.
     */
    suspend fun setServiceTier(sessionId: String, serviceTier: String)

    /** `GET /api/sessions/:id/codex-models` (RPC-wrapped: check `success`). */
    suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse

    /** `GET /api/sessions/:id/opencode-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse

    /** `GET /api/sessions/:id/grok-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse

    /** `GET /api/sessions/:id/pi-models` (RPC-wrapped) — the session's Pi catalog. */
    suspend fun getSessionPiModels(sessionId: String): PiModelsResponse

    /** `GET /api/sessions/:id/cursor-models` (RPC-wrapped: check `success`). */
    suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse

    /**
     * `GET /api/machines/:id/cursor-models` — secondary catalog merged into
     * the session's own ([getSessionCursorModels]) to fill display names and
     * extra CLI skus. Failure is tolerated (session catalog still renders).
     */
    suspend fun getMachineCursorModels(machineId: String): CursorModelsResponse

    /** `GET /api/machines/:id/agent-quotas` — the limits of the machine's agent accounts. */
    suspend fun getMachineAgentQuotas(machineId: String): AgentQuotasResponse

    /**
     * `GET /api/sessions/:id/slash-commands` (RPC-wrapped: check `success`) —
     * the composer's `/` autocomplete source (B-M3ce), merged with the
     * session's `metadata.slashCommands` names.
     */
    suspend fun getSlashCommands(sessionId: String): SlashCommandsResponse

    /** `GET /api/sessions/:id/skills` — the composer's `$` suggestion source. */
    suspend fun getSkills(sessionId: String): SkillsResponse

    /**
     * `GET /api/sessions/:id/files?query=&limit=` — ripgrep-backed file search,
     * the composer `@`-mention file source (codex/copilot flavors only; the
     * web passes `limit=50`). RPC-wrapped: check `success`.
     */
    suspend fun searchSessionFiles(
        sessionId: String,
        query: String,
        limit: Int? = null,
    ): FileSearchResponse
}
