package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/**
 * Paging envelope of `GET /api/sessions/:id/messages` (`MessagesResponse.page`
 * in `shared/src/apiTypes.ts`; semantics in
 * `docs/api/client-contract/pagination.md`). Every cursor is a `(seq, at)`
 * pair — both halves always travel together.
 */
@Serializable
data class MessagesPage(
    /** `'latest' | 'before' | 'after'`. */
    val direction: String,
    val limit: Int,
    /** Server's current epoch; mismatch on `after` ⇒ [reset] latest page. */
    val epoch: Long,
    /** `true` ⇒ discard the local window, this page replaces it. */
    val reset: Boolean,
    val nextBeforeSeq: Long? = null,
    val nextBeforeAt: Long? = null,
    val nextAfterSeq: Long? = null,
    val nextAfterAt: Long? = null,
    val snapshotHeadSeq: Long? = null,
    val snapshotHeadAt: Long? = null,
    val hasMore: Boolean,
    val readThroughRevision: Long? = null,
)
/** `GET /api/sessions/:id/messages` — messages in ascending display order. */
@Serializable
data class MessagesResponse(
    val messages: List<DecryptedMessage>,
    val page: MessagesPage,
)

/**
 * Cursor block of `GET /api/sessions/:id/messages/:messageId/context`
 * (`MessageContextResponse['page']` in `shared/src/apiTypes.ts`): the bounded
 * context window carries no direction/limit/reset keys.
 */
@Serializable
data class MessageContextPage(
    val epoch: Long,
    val nextBeforeSeq: Long? = null,
    val nextBeforeAt: Long? = null,
    val snapshotHeadSeq: Long? = null,
    val snapshotHeadAt: Long? = null,
    val hasMore: Boolean,
)

/**
 * `GET /api/sessions/:id/messages/:messageId/context` — a bounded history
 * window centered on one message. The hub answers a bare JSON `null` when the
 * message does not resolve (web `MessageContextResponse | null`).
 */
@Serializable
data class MessageContextResponse(
    val messages: List<DecryptedMessage>,
    val targetMessageId: String,
    val page: MessageContextPage,
)

/** `GET /api/sessions`. */
@Serializable
data class SessionsResponse(
    val sessions: List<SessionSummary>,
)

/** `GET /api/sessions/:id`. */
@Serializable
data class SessionResponse(
    val session: Session,
)

/** `GET /api/machines`. */
@Serializable
data class MachinesResponse(
    val machines: List<Machine>,
)

/** `POST /api/machines/:id/restart-runner` — hub ack (`{message}`). */
@Serializable
data class RestartRunnerResponse(
    val message: String,
)

/** `POST /api/auth` success body (`AuthResponse`, `shared/src/apiTypes.ts`). */
@Serializable
data class AuthResponse(
    /** The 4-hour JWT — `Authorization: Bearer` on every `/api` request. */
    val token: String,
    val user: AuthUser,
)

@Serializable
data class AuthUser(
    val id: Long,
    val username: String? = null,
    val firstName: String? = null,
    val lastName: String? = null,
)

/**
 * `GET /health` (no auth; `hub/src/web/server.ts`). [capabilities] keys are
 * additive — unknown ones must be ignored, hence the raw-`Boolean?` shape.
 */
@Serializable
data class HubHealthResponse(
    val status: String,
    val protocolVersion: Int,
    val capabilities: HubCapabilities? = null,
)

@Serializable
data class HubCapabilities(
    val workGraph: Boolean? = null,
    val titleSuggestion: Boolean? = null,
)

/**
 * `POST /api/sessions/:id/resume` — `{type: 'success', sessionId}`. The
 * returned [sessionId] **may differ** from the id the call was made on (fresh
 * spawn superseding the old row); callers must migrate drafts + navigation.
 */
@Serializable
data class ResumeSessionResponse(
    val sessionId: String,
)

/**
 * `POST /api/sessions/:id/fork` — `{sessionId}` of the freshly spawned child
 * session. Callers navigate to it; the current session is left untouched.
 * Failure is HTTP 409 with a plain `{error}` body (no machine `code`).
 */
@Serializable
data class ForkConversationResponse(
    val sessionId: String,
)

/**
 * `POST /api/sessions/:id/rewind` — `{success: true}` plus a `session`
 * refresh. The authoritative transcript change also arrives via SSE
 * (`messages-invalidated`); callers should force an authoritative reload.
 * 409 bodies carry `{error, code?, hydrateFailed?}` — the only machine
 * [code] is `ambiguous_native_boundary` (+ `_fork_safe` variant).
 */
@Serializable
data class RewindConversationResponse(
    val success: Boolean = true,
)

/**
 * `POST /api/sessions/:id/reopen` (`ReopenSessionResponseSchema`). Same
 * superseding-[sessionId] caveat as [ResumeSessionResponse].
 */
@Serializable
data class ReopenSessionResponse(
    val ok: Boolean = true,
    val sessionId: String,
    val resumed: Boolean,
    /** `'acp' | 'stream-json'` (cursor only). */
    val cursorSessionProtocol: String? = null,
)

/**
 * `GET /api/sessions/:id/cursor-chat-store` (`CursorChatStoreStatusSchema`,
 * `shared/src/apiTypes.ts`) — the runner capability probe behind the Cursor
 * reopen gate (`cursor-chat-store-status` RPC relayed through the hub). Only
 * a definitive [onDisk] `false` blocks reopen; probe errors surface as
 * soft-allow + unverified hint (#1084). Runners without the capability make
 * the endpoint answer an error, which callers treat as "unknown".
 */
@Serializable
data class CursorChatStoreStatus(
    val onDisk: Boolean,
    /** `'legacy' | 'acp'`; null when the store is gone. */
    val store: String? = null,
)

/**
 * `POST /api/sessions/:id/title-suggestion`
 * (`SessionTitleSuggestionResponseSchema`, 1–255 chars). Hub-side AI title —
 * gated by the hub health capability `titleSuggestion`.
 */
@Serializable
data class SessionTitleSuggestionResponse(
    val title: String,
)

/**
 * `DELETE /api/sessions/:id/messages/:messageId`
 * (`CancelMessageResponseSchema` — discriminated on [status]):
 * `'cancelled'` carries [localId]; `'invoked'` (too late) carries [message].
 */
@Serializable
data class CancelMessageResponse(
    val status: String,
    val localId: String? = null,
    val message: DecryptedMessage? = null,
)

@Serializable
data class RetryIndeterminateMessageResponse(
    val status: String,
    val localId: String? = null,
    val message: DecryptedMessage? = null,
)

/**
 * `POST /api/sessions/:id/messages/:messageId/steer`
 * (`SteerQueuedMessageResponseSchema` — discriminated on [status]):
 * `'steered'` → [localId]; `'invoked'` → [message]; `'failed'` → [error] + [localId].
 */
@Serializable
data class SteerQueuedMessageResponse(
    val status: String,
    val localId: String? = null,
    val message: DecryptedMessage? = null,
    val error: String? = null,
)

/**
 * `POST /api/sessions/:id/messages/queued-state` — resyncs optimistic sends
 * after reconnect (`QueuedStateResponse`, `shared/src/apiTypes.ts`).
 */
@Serializable
data class QueuedStateResponse(
    val queuedLocalIds: List<String>,
    val invokedLocalMessages: List<InvokedLocalMessage>,
    val indeterminateLocalIds: List<String> = emptyList(),
)

@Serializable
data class InvokedLocalMessage(
    val localId: String,
    val invokedAt: Long,
)

/**
 * `POST /api/machines/:id/spawn` — discriminated on [type], **not** HTTP
 * status: a failed spawn is still HTTP 200 with `type: 'error'` + [message].
 */
@Serializable
data class SpawnResponse(
    /** `'success' | 'error'`. */
    val type: String,
    val sessionId: String? = null,
    val message: String? = null,
    /** `agent_unavailable | runner_upgrade_required | outside_workspace_roots`. */
    val code: String? = null,
    val agent: String? = null,
)

/** `GET /api/sessions/:id/slash-commands` (RPC-wrapped: check [success]). */
@Serializable
data class SlashCommandsResponse(
    val success: Boolean,
    val commands: List<SlashCommand>? = null,
    val error: String? = null,
)

@Serializable
data class SlashCommand(
    val name: String,
    val description: String? = null,
    /** `'builtin' | 'user' | 'plugin' | 'project'`. */
    val source: String,
    val content: String? = null,
    val pluginName: String? = null,
)

/** `GET /api/sessions/:id/skills` (RPC-wrapped: check [success]). */
@Serializable
data class SkillsResponse(
    val success: Boolean,
    val skills: List<SkillSummary>? = null,
    val error: String? = null,
)

@Serializable
data class SkillSummary(
    val name: String,
    val description: String? = null,
)

/** `POST /api/machines/:id/list-directory` (RPC-wrapped: check [success]). */
@Serializable
data class MachineListDirectoryResponse(
    val success: Boolean,
    val entries: List<MachineDirectoryEntry>? = null,
    val error: String? = null,
)

/** `DirectoryEntry & {isGitRepo?}` (`shared/src/apiTypes.ts`). */
@Serializable
data class MachineDirectoryEntry(
    val name: String,
    /** `'file' | 'directory' | 'other'`. */
    val type: String,
    val size: Long? = null,
    /** Epoch ms (fs mtime — may arrive fractional; see [LenientEpochMs]). */
    @Serializable(with = LenientEpochMs::class)
    val modified: Long? = null,
    val isGitRepo: Boolean? = null,
)

/** `POST /api/machines/:id/paths/exists`. */
@Serializable
data class MachinePathsExistsResponse(
    val exists: Map<String, Boolean>,
    val outsideWorkspaceRoots: List<String>? = null,
)

/** `GET /api/machines/:id/agent-availability`. */
@Serializable
data class AgentAvailabilityResponse(
    val agents: List<AgentAvailabilityEntry>,
)

@Serializable
data class AgentAvailabilityEntry(
    val agent: String,
    val available: Boolean,
    /** `not_found | invalid_configuration`. */
    val reason: String? = null,
)

/**
 * `GET /api/machines/:id/codex-models` (also the session-level twin) —
 * RPC-wrapped: check [success]. A runner that does not expose the machine RPC
 * answers 503 `{success:false, code:'rpc_target_missing'}` (surfaces as
 * [app.hapi.data.api] ApiError, not this body). Added for B-M3d (new-session
 * codex model picker); `CodexModelsResponse` in `shared/src/apiTypes.ts`.
 */
@Serializable
data class CodexModelsResponse(
    val success: Boolean,
    val models: List<CodexModelSummary>? = null,
    val error: String? = null,
    val permissionModes: List<DclPermissionMode>? = null,
)

@Serializable
data class DclPermissionMode(
    val id: String,
    val displayName: String,
    val description: String,
    val isDefault: Boolean,
)

/** `CodexModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class CodexModelSummary(
    val id: String,
    val displayName: String,
    val isDefault: Boolean,
    val defaultReasoningEffort: String? = null,
    val defaultServiceTier: String? = null,
    val supportedReasoningEfforts: List<String>? = null,
    /** Service tier ids advertised for this model in the current auth/plan context (e.g. `fast`). */
    val serviceTiers: List<String>? = null,
)

/**
 * `GET /api/machines/:id/agy-models` — RPC-wrapped: check [success]. Also used
 * with `?refresh=true` (client spends its once-per-load force refresh). Ported
 * from `AgyModelsResponse` (`shared/src/apiTypes.ts`). `success:true` with a
 * populated [error] is the stale sign-in warning the web selector renders
 * amber; `success:false` means no catalog (the web UI prefixes the error with
 * an "Authentication required" label).
 */
@Serializable
data class AgyModelsResponse(
    val success: Boolean,
    val availableModels: List<AgyModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/** `AgyModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class AgyModelSummary(
    val modelId: String,
    val name: String? = null,
)

/**
 * `GET /api/machines/:id/opencode-models` — RPC-wrapped. Ported from
 * `OpencodeModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class OpencodeModelsResponse(
    val success: Boolean,
    val availableModels: List<OpencodeModelSummary>? = null,
    val cliModelSkus: List<OpencodeModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/** `OpencodeModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class OpencodeModelSummary(
    val modelId: String,
    val name: String? = null,
)

/**
 * `GET /api/machines/:id/opencode-model-variants` — RPC-wrapped. A model with
 * no advertised variants is simply absent from the map. Ported from
 * `OpencodeModelVariantsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class OpencodeModelVariantsResponse(
    val success: Boolean,
    val variants: Map<String, List<String>>? = null,
    val error: String? = null,
)

/**
 * `GET /api/machines/:id/grok-models` — RPC-wrapped. Ported from
 * `GrokModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class GrokModelsResponse(
    val success: Boolean,
    val availableModels: List<GrokModelSummary>? = null,
    val currentModelId: String? = null,
    /**
     * Nullable on purpose: the server may omit it, and the gate fires only on
     * a literal `false` (web guards with `=== false`).
     */
    val autoPermissionModeSupported: Boolean? = null,
    val error: String? = null,
)

/** `GrokModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class GrokModelSummary(
    val modelId: String,
    val name: String? = null,
    val reasoningEfforts: List<GrokReasoningEffortOption>? = null,
)

/** `GrokReasoningEffortOption` (`shared/src/apiTypes.ts`). */
@Serializable
data class GrokReasoningEffortOption(
    val value: String,
    val name: String? = null,
    val isDefault: Boolean? = null,
)

/**
 * `GET /api/machines/:id/copilot-models` — RPC-wrapped. Ported from
 * `CopilotModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class CopilotModelsResponse(
    val success: Boolean,
    val availableModels: List<CopilotModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/** `CopilotModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class CopilotModelSummary(
    val modelId: String,
    val name: String? = null,
)

/**
 * `GET /api/machines/:id/kimi-models` — RPC-wrapped. Ported from
 * `KimiModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class KimiModelsResponse(
    val success: Boolean,
    val availableModels: List<KimiModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/** `KimiModelSummary` (`shared/src/apiTypes.ts`). */
@Serializable
data class KimiModelSummary(
    val modelId: String,
    val name: String? = null,
    val provider: String? = null,
)

/**
 * `GET /api/machines/:id/pi-models` — RPC-wrapped. Ported from
 * `PiModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class PiModelsResponse(
    val success: Boolean,
    val availableModels: List<PiModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/**
 * `PiModelSummary` (`shared/src/apiTypes.ts`). [thinkingLevelMap] mirrors the
 * wire `thinkingLevelMap: Record<string, string | null>` — an explicit null
 * value means "level not supported by this model".
 */
@Serializable
data class PiModelSummary(
    val provider: String,
    val modelId: String,
    val name: String? = null,
    val contextWindow: Long? = null,
    val reasoning: Boolean? = null,
    val thinkingLevelMap: Map<String, String?>? = null,
)

/**
 * `GET /api/sessions/:id/grok-reasoning-effort-options` — RPC-wrapped.
 * Ported from `GrokReasoningEffortResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class GrokReasoningEffortResponse(
    val success: Boolean,
    val options: List<GrokReasoningEffortOption>? = null,
    val currentValue: String? = null,
    val error: String? = null,
)

/** `OpencodeReasoningEffortOption` (`shared/src/apiTypes.ts`). */
@Serializable
data class OpencodeReasoningEffortOption(
    val value: String,
    val name: String? = null,
)

/**
 * `GET /api/sessions/:id/opencode-reasoning-effort-options` — RPC-wrapped.
 * [currentModelId] lets clients detect a pending model switch (the backend
 * still reports the previous model's options). Ported from
 * `OpencodeReasoningEffortResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class OpencodeReasoningEffortResponse(
    val success: Boolean,
    val options: List<OpencodeReasoningEffortOption>? = null,
    val currentValue: String? = null,
    val currentModelId: String? = null,
    val targetModelId: String? = null,
    val error: String? = null,
)

/** `POST /api/sessions/:id/upload` (RPC-wrapped: check [success]). */
@Serializable
data class UploadFileResponse(
    val success: Boolean,
    /** Pass through as `AttachmentMetadata.path` when sending the message. */
    val path: String? = null,
    val error: String? = null,
)

/** `POST /api/sessions/:id/upload/delete` (RPC-wrapped: check [success]). */
@Serializable
data class DeleteUploadResponse(
    val success: Boolean,
    val error: String? = null,
)

/** `POST /api/voice/transcription` (the one multipart endpoint). */
@Serializable
data class TranscriptionResponse(
    val text: String,
    val language: String? = null,
)

/**
 * `GET /api/voice/transcription/providers` — only providers whose keys are
 * configured on the hub (`listConfiguredTranscriptionProviders`,
 * `shared/src/voice.ts`). Empty ⇒ dictation is unavailable. Added in B-M3ce.
 */
@Serializable
data class TranscriptionProvidersResponse(
    val providers: List<TranscriptionProviderInfo>,
)

/** `TranscriptionProviderInfo` (`shared/src/voice.ts`). */
@Serializable
data class TranscriptionProviderInfo(
    /** `openai | elevenlabs | deepgram | groq | openai-compatible | browser-local`. */
    val id: String,
    val label: String,
    /** Subset of `standard` / `realtime`; native dictation uses `standard`. */
    val modes: List<String>,
)

/**
 * `GET /api/hub-settings` — only what the app reads (readable by every
 * namespace). [translateInputByDefault] is the hub-wide input-translation
 * default for sessions without an explicit `metadata.translateInput`;
 * absent (older hub) ⇒ off. [followUpDefault] (`'steer' | 'queue'`) is absent
 * on a hub that does not accept `deliveryMode: "default"`.
 */
@Serializable
data class HubSettingsResponse(
    val translateInputByDefault: Boolean = false,
    val autoBridgeTransientModelErrors: Boolean? = null,
    val followUpDefault: String? = null,
    /** Hub opt-in for the AGENT_NOTIFY_SUMMARY prompt contract (web Settings → General). */
    val sessionSummaryContract: Boolean? = null,
    /** Show compact AGENT_NOTIFY_SUMMARY in chat (default off / hide). */
    val sessionSummaryInChat: Boolean? = null,
)

/** `inputTranslation` in `GET /api/features` — true when the hub has a translation provider. */
@Serializable
data class InputTranslationFeature(
    val available: Boolean = false,
)

/**
 * `GET /api/features` — only the fields a native client branches on;
 * `ignoreUnknownKeys` drops the rest (`githubPrAwareness`, `prChipDisplay`).
 * [inputTranslation] is optional on the wire; absent ⇒ unavailable.
 */
@Serializable
data class FeaturesResponse(
    val inputTranslation: InputTranslationFeature? = null,
) {
    val inputTranslationAvailable: Boolean get() = inputTranslation?.available == true
}

/**
 * `GET /api/sessions/:id/cursor-models` and `GET /api/machines/:id/cursor-models`
 * (`CursorModelsResponse` in `shared/src/apiTypes.ts`). RPC-wrapped: check [success].
 */
@Serializable
data class CursorModelsResponse(
    val success: Boolean,
    val availableModels: List<CursorModelSummary>? = null,
    /** CLI `agent --list-models` skus; variant rows under the ACP bases. */
    val cliModelSkus: List<CursorModelSummary>? = null,
    val currentModelId: String? = null,
    val parameterized: Boolean? = null,
    val error: String? = null,
)

@Serializable
data class CursorModelSummary(val modelId: String, val name: String? = null)
