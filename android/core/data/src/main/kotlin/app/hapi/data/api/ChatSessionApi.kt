package app.hapi.data.api

import app.hapi.protocol.wire.ApprovePermissionRequest
import app.hapi.protocol.wire.CancelMessageResponse
import app.hapi.protocol.wire.CursorChatStoreStatus
import app.hapi.protocol.wire.DeliverQueuedMessageNowResponse
import app.hapi.protocol.wire.ForceStopRequest
import app.hapi.protocol.wire.ForceStopResponse
import app.hapi.protocol.wire.RetryIndeterminateMessageResponse
import app.hapi.protocol.wire.CodexModelsResponse
import app.hapi.protocol.wire.CursorModelsResponse
import app.hapi.protocol.wire.DeleteUploadResponse
import app.hapi.protocol.wire.DshModelsResponse
import app.hapi.protocol.wire.HermesModelsResponse
import app.hapi.protocol.wire.ZcodeModelsResponse
import app.hapi.protocol.wire.ForkBoundary
import app.hapi.protocol.wire.ForkConversationResponse
import app.hapi.protocol.wire.ForkPreviewResponse
import app.hapi.protocol.wire.AgyModelsResponse
import app.hapi.protocol.wire.CopilotModelsResponse
import app.hapi.protocol.wire.GrokReasoningEffortResponse
import app.hapi.protocol.wire.KimiModelsResponse
import app.hapi.protocol.wire.ModelErrorBridgeResponse
import app.hapi.protocol.wire.OpencodeReasoningEffortResponse
import app.hapi.protocol.wire.BranchConversationRequest
import app.hapi.protocol.wire.BranchConversationResponse
import app.hapi.protocol.wire.ClaudeModelsResponse
import app.hapi.protocol.wire.PiModelsResponse
import app.hapi.protocol.wire.FeaturesResponse
import app.hapi.protocol.wire.QueuedStateResponse
import app.hapi.protocol.wire.FileSearchResponse
import app.hapi.protocol.wire.HubSettingsResponse
import app.hapi.protocol.wire.ResumeSessionResponse
import app.hapi.protocol.wire.RewindConversationResponse
import app.hapi.protocol.wire.SendMessageRequest
import app.hapi.protocol.wire.SlashCommandsResponse
import app.hapi.protocol.wire.SkillsResponse
import app.hapi.protocol.wire.SteerQueuedMessageResponse
import app.hapi.protocol.wire.UploadFileResponse

/**
 * What settling a send the user stopped on the wire asks of the hub (web
 * `useAbortedSendReconciler` and the row actions' `tellTheHubOf`).
 */
interface AbortedSendApi {
    /** `POST /api/sessions/:id/messages/queued-state` — the hub's word on messages it may hold, by local id. */
    suspend fun getQueuedState(sessionId: String, localIds: List<String>): QueuedStateResponse

    /**
     * `DELETE /api/sessions/:id/messages/:messageId?automatic=1` — the page's
     * own cancel, by the row's id or its local id, and not the user's hand: the
     * hub leaves by it a row whose delivery it cannot make out, for the user to
     * resolve. A cancel that stood is remembered by the hub, so a request of
     * that message still on its way is not taken in when it lands.
     */
    suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse

    /**
     * `POST /api/sessions/:id/messages`, read: false when the hub took
     * nothing in — it had been told of a cancel for a message of that id
     * before the request arrived (web `cancelledBeforeArrival`). An
     * implementation that cannot tell sends the request and says true.
     */
    suspend fun postMessage(sessionId: String, message: SendMessageRequest): Boolean
}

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
     * Progress-reporting overload for slow mobile uplinks (OPT-27). Defaults
     * to delegating to the 4-argument overload so test fakes need not change.
     */
    suspend fun uploadFile(
        sessionId: String,
        filename: String,
        contentBase64: String,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)?,
    ): UploadFileResponse = uploadFile(sessionId, filename, contentBase64, mimeType)

    /**
     * Raw-byte upload entry point (`R3-13`): [HapiApi] routes payloads above
     * `2 MiB` through the hub's chunked binary upload endpoints
     * (`POST /api/sessions/:id/uploads` + `2 MiB` chunks with per-chunk backoff
     * retry + `/finalize`, with small-file and legacy-hub fallback to direct
     * base64 upload). Defaults to base64 + [uploadFile] so existing test fakes
     * remain source-compatible without change.
     */
    suspend fun uploadFileBytes(
        sessionId: String,
        filename: String,
        bytes: ByteArray,
        mimeType: String,
        onProgress: ((bytesWritten: Long, totalBytes: Long) -> Unit)? = null,
    ): UploadFileResponse {
        val base64 = java.util.Base64.getEncoder().encodeToString(bytes)
        return uploadFile(sessionId, filename, base64, mimeType, onProgress)
    }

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
 * and [AttachmentUploadApi] for the composer attachment flow (B-M3f); the
 * model-error bridge, the running Copilot / Kimi session's catalogs and the
 * agy pick-with-effort ride on it through [ModelErrorApi],
 * [SessionModelCatalogsApi] and [ModelEffortSwitchApi], and the sheet's two
 * numbered modes plus Pi's provider-qualified pick through
 * [SessionConfigModesApi].
 */
interface ChatSessionApi : MessagesApi, AttachmentUploadApi, AbortedSendApi, ModelErrorApi, SessionModelCatalogsApi, ModelEffortSwitchApi, SessionConfigModesApi {
    /** The page's own cancel; an implementation that cannot tell it from the user's sends the same request. */
    override suspend fun cancelMessageOfThePage(sessionId: String, messageId: String): CancelMessageResponse =
        cancelMessage(sessionId, messageId)

    /** The send, read; by default unread: the request goes and the hub is trusted to have taken it. */
    override suspend fun postMessage(sessionId: String, message: SendMessageRequest): Boolean = run {
        sendMessage(sessionId, message)
        true
    }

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

    /** `POST /api/sessions/:id/messages/:messageId/deliver-now` — `delivered`/`invoked`/`busy`/`unavailable`/`scheduled`/`not-found`. */
    suspend fun deliverQueuedMessageNow(sessionId: String, messageId: String): DeliverQueuedMessageNowResponse

    /** `POST /api/sessions/:id/abort` — active sessions only, confirm-free. */
    suspend fun abortSession(sessionId: String)

    /**
     * `POST /api/sessions/:id/force-stop` — a stop for a session that an abort
     * did not stop or cannot reach (it need not be online). [request]'s `kill`
     * is the caller's word that the session can be resumed once its process is
     * gone, so the Runner may end it. Answers with which way the stop went.
     */
    suspend fun forceStopSession(sessionId: String, request: ForceStopRequest): ForceStopResponse

    /**
     * `POST /api/sessions/:id/switch` — hand a terminal-controlled session to
     * remote control (the hub refuses shared sessions with 409
     * `control_mode_not_applicable`, and ones that are not active). A stand-in
     * that cannot take it says so with [UnsupportedOperationException] (the
     * [branchConversation] precedent); the sheet's caller treats that like any
     * failed change.
     */
    suspend fun switchSession(sessionId: String) {
        throw UnsupportedOperationException("switchSession not wired")
    }

    /**
     * `GET /api/sessions/:id/messages/:messageId/attachments/:attachmentId/preview`
     * — the bytes of an inline image preview the message page left out (a
     * stored row marks it `hasPreview` and carries no `previewUrl`; web
     * `fetchMessageAttachmentPreviewBlob`). 404 when the hub has no such
     * preview, which the bubble renders as its filename chip.
     *
     * Stand-ins that do not serve it answer [UnsupportedOperationException] —
     * the [branchConversation] precedent — and every caller treats that as
     * "no preview", exactly like a 404.
     */
    suspend fun messageAttachmentPreview(
        sessionId: String,
        messageId: String,
        attachmentId: String,
    ): MessageAttachmentPreview = throw UnsupportedOperationException("messageAttachmentPreview not wired")

    /** `GET /api/features` — hub feature discovery (input translation availability). */
    suspend fun getFeatures(): FeaturesResponse

    /** `GET /api/hub-settings` — hub-wide settings (input-translation default). */
    suspend fun getPublicHubSettings(): HubSettingsResponse

    suspend fun getHubSettings(): app.hapi.protocol.wire.HubSettings? = null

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
     * `POST /api/sessions/:id/fork-preview` (`ForkPreviewRequestSchema`).
     * Returns the hub's authoritative cut preview and boundary confirmation
     * token; older hubs without the route answer HTTP 404.
     */
    suspend fun forkPreview(
        sessionId: String,
        intent: String,
        messageLocalId: String? = null,
    ): ForkPreviewResponse

    /**
     * `POST /api/sessions/:id/fork` (`ForkConversationRequestSchema`).
     * `messageLocalId == null` forks the current conversation head (or latest
     * completed turn when [latestCompleted] is true); a value forks at that
     * invoked history boundary. Returns the child session id — the caller
     * navigates to it, the current session is untouched. Errors are HTTP 409
     * `{error, code?}` (`boundary_moved` / busy / boundary not invoked / …).
     */
    suspend fun forkConversation(
        sessionId: String,
        messageLocalId: String? = null,
        latestCompleted: Boolean? = null,
        boundary: ForkBoundary? = null,
    ): ForkConversationResponse

    /** `POST /api/sessions/:id/branch` — portable visible-history branch into Claude or Codex. */
    suspend fun branchConversation(
        sessionId: String,
        request: BranchConversationRequest,
    ): BranchConversationResponse = throw UnsupportedOperationException("branchConversation not wired")

    /**
     * `POST /api/sessions/:id/rewind` (`RewindConversationRequestSchema`) —
     * truncates the session at the invoked [messageLocalId] boundary and
     * emits `messages-invalidated` over SSE. 409 bodies may carry machine
     * [code] `boundary_moved` / `ambiguous_native_boundary` /
     * `ambiguous_native_boundary_fork_safe`.
     */
    suspend fun rewindConversation(
        sessionId: String,
        messageLocalId: String,
        boundary: ForkBoundary? = null,
    ): RewindConversationResponse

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
     * `POST /api/sessions/:id/service-tier` (codex) — `'standard' | 'fast'`;
     * an explicit `'standard'` persists Fast-off distinctly from an untouched
     * session, null clears back to the account default.
     */
    suspend fun setServiceTier(sessionId: String, serviceTier: String?)

    /** `GET /api/sessions/:id/codex-models` (RPC-wrapped: check `success`). */
    suspend fun getSessionCodexModels(sessionId: String): CodexModelsResponse

    /**
     * `GET /api/machines/:id/codex-models` (RPC-wrapped: check `success`) —
     * the machine's catalog, which a session not shared by several clients
     * uses (web `useCodexModels`).
     */
    suspend fun getMachineCodexModels(machineId: String): CodexModelsResponse

    /** `GET /api/sessions/:id/opencode-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionOpencodeReasoningEffortOptions(sessionId: String): OpencodeReasoningEffortResponse

    /** `GET /api/sessions/:id/grok-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionGrokReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse

    /** `GET /api/sessions/:id/pi-models` (RPC-wrapped) — the session's Pi catalog. */
    suspend fun getSessionPiModels(sessionId: String): PiModelsResponse

    /**
     * `GET /api/machines/:id/claude-models` (RPC-wrapped) — the machine's
     * Claude model list, as the web's `useClaudeModels` asks it for a Claude
     * session (there is no session-level one). A stand-in that does not know
     * it answers that it is unsupported.
     */
    suspend fun getMachineClaudeModels(machineId: String): ClaudeModelsResponse =
        ClaudeModelsResponse(success = false, error = "Unsupported")

    /**
     * `GET /api/sessions/:id/dsh-models` (RPC-wrapped) — the active DSH
     * session's model catalog. Ids are opaque ACP config-option values sent
     * back verbatim when switching.
     */
    suspend fun getSessionDshModels(sessionId: String): DshModelsResponse

    /**
     * `GET /api/sessions/:id/hermes-models` (RPC-wrapped) — the active
     * Hermes session's model catalog (ListHermesModels). Ids are opaque
     * `provider:model` picker values sent back verbatim when switching.
     */
    suspend fun getSessionHermesModels(sessionId: String): HermesModelsResponse

    /**
     * `GET /api/sessions/:id/zcode-models` (RPC-wrapped) — the active ZCode
     * session's model catalog (ListZcodeModels, session-scoped like hermes).
     * Ids are opaque `providerId\modelId` config-option values sent back
     * verbatim when switching.
     */
    suspend fun getSessionZcodeModels(sessionId: String): ZcodeModelsResponse

    /** `GET /api/sessions/:id/cursor-models` (RPC-wrapped) — ACP wires + CLI skus. */
    suspend fun getSessionCursorModels(sessionId: String): CursorModelsResponse

    /**
     * `GET /api/machines/:id/cursor-models` — secondary catalog merged into
     * the session's own ([getSessionCursorModels]) to fill display names and
     * extra CLI skus. Failure is tolerated (session catalog still renders).
     */
    suspend fun getMachineCursorModels(machineId: String): CursorModelsResponse

    /**
     * `GET /api/sessions/:id/slash-commands` (RPC-wrapped: check `success`) —
     * the composer's `/` autocomplete source (B-M3ce), merged with the
     * session's `metadata.slashCommands` names.
     */
    suspend fun getSlashCommands(sessionId: String): SlashCommandsResponse

    /**
     * `GET /api/sessions/:id/skills` (RPC-wrapped: check `success`) — the
     * composer's `$` skills autocomplete source.
     */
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

/**
 * The conversation's two ways out of a model error (web
 * `components/ModelErrorBanner.tsx` → `acknowledgeModelError` /
 * `bridgeModelError`), and the running Copilot / Kimi session's own model
 * catalogs (web `useCopilotModels`, `useKimiModelsForSession` and their
 * reasoning-effort twins). Each has a default so a stand-in that knows
 * nothing of it compiles — and says so at the call, as [switchSession] does.
 */
interface ModelErrorApi {
    /** `POST /api/sessions/:id/model-error/acknowledge` `{eventId}` — the banner's Dismiss, for the record. */
    suspend fun acknowledgeModelError(sessionId: String, eventId: String) {
        throw UnsupportedOperationException("acknowledgeModelError not wired")
    }

    /** `POST /api/sessions/:id/model-error/bridge` `{eventId}` — `{ok, reason?}`; a refusal the hub words in `reason` is the answer, not a throw. */
    suspend fun bridgeModelError(sessionId: String, eventId: String): ModelErrorBridgeResponse {
        throw UnsupportedOperationException("bridgeModelError not wired")
    }
}

/**
 * The running session's flavor catalogs its settings sheet asks for beyond
 * the per-flavor ones above: Copilot's and Kimi's own model lists (web
 * `useCopilotModels`, `useKimiModelsForSession`) and thought-level rows, and
 * the machine's agy list where the web's `useAgyModels` reads a session's.
 * Each has a default so a stand-in that knows nothing of it says so, as a
 * `success: false` answer would.
 */
interface SessionModelCatalogsApi {
    /** `GET /api/sessions/:id/copilot-models` (RPC-wrapped). */
    suspend fun getSessionCopilotModels(sessionId: String): CopilotModelsResponse =
        CopilotModelsResponse(success = false, error = "Unsupported")

    /** `GET /api/sessions/:id/kimi-models` (RPC-wrapped). */
    suspend fun getSessionKimiModels(sessionId: String): KimiModelsResponse =
        KimiModelsResponse(success = false, error = "Unsupported")

    /** `GET /api/sessions/:id/copilot-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionCopilotReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        GrokReasoningEffortResponse(success = false, error = "Unsupported")

    /** `GET /api/sessions/:id/kimi-reasoning-effort-options` (RPC-wrapped). */
    suspend fun getSessionKimiReasoningEffortOptions(sessionId: String): GrokReasoningEffortResponse =
        GrokReasoningEffortResponse(success = false, error = "Unsupported")

    /** `GET /api/machines/:id/agy-models` (RPC-wrapped) — the same machine-level endpoint the create form reads. */
    suspend fun getMachineAgyModels(machineId: String, refresh: Boolean = false): AgyModelsResponse =
        AgyModelsResponse(success = false, error = "Unsupported")
}

/**
 * `POST /model` with the effort sent along (web `setModel(model, { effort })`):
 * agy's effort is part of its model pick. Its own name, since the pick and
 * the `{provider, modelId}` twin above would read alike to the JVM.
 */
interface ModelEffortSwitchApi {
    /** `POST /api/sessions/:id/model` `{model, effort}` — the hub takes `effort` for agy (and claude); [effort] null clears it. */
    suspend fun setModelAndEffort(sessionId: String, model: String?, effort: String?) {
        throw UnsupportedOperationException("setModelAndEffort not wired")
    }
}

/**
 * The running session's two numbered modes (codex collaboration, copilot
 * agent) and Pi's provider-qualified model pick — the settings sheet's
 * remaining posts (web `handleCollaborationModeChange`,
 * `handleCopilotAgentModeChange`, and `handleModelChange({provider, modelId})`).
 * Kept apart from [ChatSessionApi] so a chat fake carries none of them; a
 * stand-in that cannot take one says so with [UnsupportedOperationException]
 * (the [ChatSessionApi.branchConversation] precedent), which the sheet's
 * caller treats like any failed change.
 */
interface SessionConfigModesApi {
    /**
     * `POST /api/sessions/:id/model` `{model: {provider, modelId}}` — Pi's
     * pick. A bare model id cannot be resolved to a provider by the runner,
     * so the pair always goes together.
     */
    suspend fun setPiModel(sessionId: String, provider: String, modelId: String) {
        throw UnsupportedOperationException("setPiModel not wired")
    }

    /** `POST /api/sessions/:id/collaboration-mode` (codex) — `'default' | 'plan'`. */
    suspend fun setCollaborationMode(sessionId: String, mode: String) {
        throw UnsupportedOperationException("setCollaborationMode not wired")
    }

    /** `POST /api/sessions/:id/copilot-agent-mode` (copilot) — `'interactive' | 'plan' | 'autopilot'`. */
    suspend fun setCopilotAgentMode(sessionId: String, mode: String) {
        throw UnsupportedOperationException("setCopilotAgentMode not wired")
    }
}
