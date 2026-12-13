package app.hapi.protocol.wire

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** One entry of `MessagesPage.rowHashes` on a manifest response (`rowHashes=1`). */
@Serializable
data class RowHashEntry(
    val id: String,
    val hash: String,
)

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
    /** Manifest entries returned when queried with `rowHashes=1`; absent on older hubs / full pages. */
    val rowHashes: List<RowHashEntry>? = null,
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

/**
 * `GET /api/sessions`.
 *
 * [serverTime] is the hub's own epoch at the moment it answered (`shared/src/apiTypes.ts`
 * `SessionsResponse.serverTime`): the list's clock sample (`HubClock`), so a phone whose
 * wall clock is off still ages its rows against the hub rather than against itself. Absent
 * on hubs of an earlier build, and on listings that never carried it.
 */
@Serializable
data class SessionsResponse(
    val sessions: List<SessionSummary>,
    val serverTime: Long? = null,
)

/** `GET /api/sessions/:id`. */
@Serializable
data class SessionResponse(
    val session: Session,
)

/**
 * `GET /api/sessions/:id/jobs` (tiann/hapi#1404) — the session's whole job
 * list plus the primary (earliest-started running) job the list row shows.
 * The summary row carries only the primary, but the delete flow must clear
 * every `running` job before the hub's `DELETE /sessions/:id` will agree;
 * terminal jobs are left alone (the hub only blocks on running ones).
 */
@Serializable
data class SessionJobsResponse(
    val jobs: List<AttachedJob> = emptyList(),
    /** The same projection the session row renders; null when no job runs. */
    val primary: AttachedJob? = null,
    /**
     * The hub's verdict on that projection (`live|stale|none`, web
     * `AttachedJobPrimaryState`): the word a client should choose its wording
     * by instead of recomputing liveness from a heartbeat and its own clock.
     * Null on hubs of an earlier build — and absent, unknown and `none` all mean
     * the same thing here (see [primaryVerdict]).
     */
    val primaryState: String? = null,
    /**
     * The hub's own epoch when it answered: the moment every age about these
     * rows is measured against. Absent on hubs of an earlier build, where the
     * caller has nothing better than its own clock.
     */
    val serverTime: Long? = null,
) {
    /**
     * The hub's answer, never a recomputation: `LIVE` means the session is busy
     * (a delete answers `409 attached_job_running`), `STALE` means the running
     * rows stopped reporting and their records may be cleared, `NONE` means
     * there is no running row.
     *
     * A hub that said nothing — an earlier build, or a value this client does
     * not know — reads as [AttachedJobPrimaryState.NONE], because silence
     * licenses no erase: the hub's own 409 still names the job it refuses over.
     * Guessing a verdict from a heartbeat is what the 2026-12-11 audit removed.
     */
    val primaryVerdict: AttachedJobPrimaryState
        get() = AttachedJobPrimaryState.fromWire(primaryState)
}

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
    /**
     * The build the hub runs, as the one who installed it named it
     * (`HAPI_BUILD_TAG`, `v29.247-stack`). Null on a hub installed without a
     * tag, and absent on one from before the field: the page then says nothing
     * rather than the app's own version, which is a different program's number
     * (2026-12-11 audit, D8).
     */
    val version: String? = null,
    val capabilities: HubCapabilities? = null,
) {
    /** The build's name when the hub gave one (blank and absent are the same answer). */
    val buildName: String? get() = version?.trim()?.takeIf { it.isNotEmpty() }
}

@Serializable
data class HubCapabilities(
    val workGraph: Boolean? = null,
    val titleSuggestion: Boolean? = null,
    /** Calls between runners: a hub of a build that relays them says so. */
    val modelRelay: Boolean? = null,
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
 * `POST /api/sessions/:id/title-suggestion`
 * (`SessionTitleSuggestionResponseSchema`, 1–255 chars). Hub-side AI title —
 * gated by the hub health capability `titleSuggestion`.
 */
@Serializable
data class SessionTitleSuggestionResponse(
    val title: String,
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
 * `DELETE /api/sessions/:id/messages/:messageId`
 * (`CancelMessageResponseSchema` — discriminated on [status]):
 * `'cancelled'` carries [localId] and optional [unconfirmed] (true when the
 * hub dropped its row with no CLI socket in the session room to confirm it);
 * `'invoked'` (too late) carries [message]; `'busy'` means delivery outcome
 * could not be confirmed yet.
 */
@Serializable
data class CancelMessageResponse(
    val status: String,
    val localId: String? = null,
    val message: DecryptedMessage? = null,
    val unconfirmed: Boolean? = null,
) {
    /** True when the hub dropped its row without agent-side confirmation. */
    val isUnconfirmedCancel: Boolean get() = status == "cancelled" && unconfirmed == true
}

/**
 * `GET /api/hub-settings` (`HubSettingsResponseSchema`) — readable by every
 * authenticated namespace; only the hub owner can update it.
 *
 * Upstream carries only the two sessionSummary fields; [autoTitlePerTurn],
 * [disablePeerTools], [peerToolsBotsOnly] and the rest are nullable so a hub
 * that omits them still parses, and the UI hides those parts when null.
 */
@Serializable
data class HubSettings(
    val sessionSummaryContract: Boolean,
    /** Show compact AGENT_NOTIFY_SUMMARY in chat (default off / hide). */
    val sessionSummaryInChat: Boolean,
    /** Rewrite the session title at the end of every user turn (fork ext, default off). */
    val autoTitlePerTurn: Boolean? = null,
    /** Hide peer-session tools (list_peers / inspect_peer / ping_peer) (fork ext, default off). */
    val disablePeerTools: Boolean? = null,
    /** With [disablePeerTools], still give the peer-session tools to bots' home chats (default off; a hub that predates it omits it). */
    val peerToolsBotsOnly: Boolean? = null,
    /** Translate user prompts to English in sessions without an explicit choice of their own (default off; omitted by an older hub). */
    val translateInputByDefault: Boolean? = null,
    /** Developer-mode telemetry level: 0 off (the default, opt-in only), 1 metadata, 2 detailed, 3 debug. */
    val telemetryLevel: Int? = null,
    /** Where the level came from: `env` (pinned, not to be changed here), `file` or `default`. */
    val telemetryLevelSource: String? = null,
    /**
     * What new sessions start on when the caller says nothing (`ResolvedPeerSpawnDefaultsSchema`; Settings →
     * General): the hub resolves them, so all three are set — the stock ones are the agent `claude`, the permission
     * mode `yolo` and the model `sonnet` for Claude. Null from a hub that has none (2026-12-04, batch 44: the
     * create form opens on these, as the web's does).
     */
    val peerSpawnDefaults: PeerSpawnDefaults? = null,
    /** Whether passive quota reads may probe runners. Null means the hub did not report this setting. */
    val agentQuotaAutoRefresh: Boolean? = null,
)

/**
 * `GET /api/hub-settings`'s `peerSpawnDefaults`: the default agent, the default permission mode (as the hub
 * resolved it for that agent), and a model per flavor.
 */
@Serializable
data class PeerSpawnDefaults(
    val agent: String? = null,
    val permissionMode: String? = null,
    val models: Map<String, String> = emptyMap(),
)

/**
 * `PUT /api/hub-settings` body (`UpdateHubSettingsRequestSchema`): at least
 * one field; `explicitNulls = false` keeps unset fields out of the JSON.
 */
@Serializable
data class UpdateHubSettingsRequest(
    val sessionSummaryContract: Boolean? = null,
    val sessionSummaryInChat: Boolean? = null,
    val autoTitlePerTurn: Boolean? = null,
    val disablePeerTools: Boolean? = null,
    val peerToolsBotsOnly: Boolean? = null,
    val translateInputByDefault: Boolean? = null,
    /** 0 turns it off; 1 is what the page's switch turns on (web: "L2/L3 stay reachable via the API for debugging"). */
    val telemetryLevel: Int? = null,
    /**
     * The defaults for a new session and for a peer spawn (Settings → General, the agents block): the page sends the three
     * together (`PeerSpawnDefaultsSchema`; what is left out falls back to the stock ones). A model of `""` clears that
     * flavour's own.
     */
    val peerSpawnDefaults: PeerSpawnDefaults? = null,
    val agentQuotaAutoRefresh: Boolean? = null,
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
 * `POST /api/sessions/:id/messages/:messageId/deliver-now`
 * (`DeliverQueuedMessageNowResponseSchema` — discriminated on [status]):
 * `'delivered'`, `'busy'`, `'unavailable'` and `'scheduled'` → [localId];
 * `'invoked'` → [message]; `'not-found'` → neither.
 */
@Serializable
data class DeliverQueuedMessageNowResponse(
    val status: String,
    val localId: String? = null,
    val message: DecryptedMessage? = null,
)

/**
 * `POST /api/sessions/:id/force-stop` (`ForceStopResponseSchema`): what the
 * hub answers to a stop for a session that an abort did not stop or cannot
 * reach. [outcome] says which way it went; [pausedTasks] is how many of the
 * session's scheduled tasks were paused because their prompt was still
 * waiting.
 */
@Serializable
data class ForceStopResponse(
    val ok: Boolean = true,
    val outcome: ForceStopOutcome,
    val pausedTasks: Int = 0,
)

/**
 * The way a forced stop went, as the hub reports it.
 *
 * - [ALREADY_IDLE]: the session was not running.
 * - [ABORTED]: one more Abort did it; the process is still there.
 * - [KILLED]: the Runner ended the process.
 * - [DETACHED]: the hub could not end it, and only marked the session stopped.
 */
@Serializable
enum class ForceStopOutcome {
    @SerialName("already-idle") ALREADY_IDLE,
    @SerialName("aborted") ABORTED,
    @SerialName("killed") KILLED,
    @SerialName("detached") DETACHED,
}

/**
 * `POST /api/sessions/:id/messages/queued-state` — resyncs optimistic sends
 * after reconnect (`QueuedStateResponse`, `shared/src/apiTypes.ts`).
 */
@Serializable
data class QueuedStateResponse(
    val queuedLocalIds: List<String>,
    val invokedLocalMessages: List<InvokedLocalMessage>,
    val indeterminateLocalIds: List<String> = emptyList(),
    /**
     * Subset of [indeterminateLocalIds] still awaiting delivery
     * confirmation (`dispatchingLocalIds`, `shared/src/apiTypes.ts`): the
     * CLI reported a live dispatch for them, so they say "waiting for agent
     * confirmation" instead of "outcome unknown". Absent on older hubs.
     */
    val dispatchingLocalIds: List<String> = emptyList(),
    /**
     * Neither a row of the hub nor waiting anywhere: a cancel of it stood
     * shortly before, and the hub will not take the message in should its
     * request land after all (web `cancelledBeforeArrivalLocalIds`; sent only
     * when there is one).
     */
    val cancelledBeforeArrivalLocalIds: List<String> = emptyList(),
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

/** `OpencodeModelSummary` (`shared/src/apiTypes.ts`); also the cursor CLI SKU row. */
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
 * `GET /api/machines/:id/cursor-models` — the opencode shape plus the
 * `parameterized` flag. Ported from `CursorModelsResponse`
 * (`shared/src/apiTypes.ts`).
 */
@Serializable
data class CursorModelsResponse(
    val success: Boolean,
    val availableModels: List<OpencodeModelSummary>? = null,
    val cliModelSkus: List<OpencodeModelSummary>? = null,
    val currentModelId: String? = null,
    val parameterized: Boolean? = null,
    val error: String? = null,
)

/**
 * `GET /api/machines/:id/grok-models?cwd=` (RPC-wrapped: check [success]) —
 * the directory-scoped Grok probe; `GrokModelsResponse` in
 * `shared/src/apiTypes.ts`. This slice consumes only
 * [autoPermissionModeSupported] (the create-form Auto gate); model discovery
 * stays deferred and unknown fields are ignored by [HapiJson].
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

/** `ClaudeModelSummary` (`shared/src/apiTypes.ts`) — one row of the `claude` CLI's own model picker. */
@Serializable
data class ClaudeModelSummary(
    /**
     * What `claude --model` accepts: an alias that follows the family
     * (`opus`) or a full model id; from the hub's model catalog,
     * `src_xxxxxxxx:` and the model string ([app.hapi.protocol.catalog.ModelCatalog.parseClaudeCatalogValue]).
     */
    val value: String,
    val displayName: String? = null,
    /** Set when the hub's model catalog answered: the gateway the model lives on. */
    val sourceId: String? = null,
    /** That gateway's name; rows of one gateway sit under it. */
    val sourceName: String? = null,
    /** `false` = shown but not pickable on this machine, with [unavailableReason] saying why. */
    val available: Boolean? = null,
    /** The hub's code of why not (`machine-offline`, `machine-old-runner`, …). */
    val unavailableReason: String? = null,
    /** The model the session is on right now (a list the hub could compare with a session only). */
    val isCurrent: Boolean? = null,
    /** Effort levels the model accepts: an empty list = no effort control; null = unknown. */
    val effortLevels: List<String>? = null,
)

/**
 * `GET /api/machines/:id/claude-models` — RPC-wrapped: check [success].
 * Ported from `ClaudeModelsResponse` (`shared/src/apiTypes.ts`).
 */
@Serializable
data class ClaudeModelsResponse(
    val success: Boolean,
    /** Present when this list came from the hub's model catalog; absent when the runner's own list answered. */
    val catalogRevision: Long? = null,
    val availableModels: List<ClaudeModelSummary>? = null,
    val error: String? = null,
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
 * `GET /api/machines/:id/dsh-models` (also the session-level twin) —
 * RPC-wrapped: check [success]. Ported from `DshModelsResponse`
 * (`shared/src/apiTypes.ts`). Model ids are opaque ACP config-option values
 * (dsh 0.2.x: JSON-encoded `["provider","model"]` tuples flattened
 * server-side) and must be sent back verbatim when switching.
 */
@Serializable
data class DshModelsResponse(
    val success: Boolean,
    /** Present when this list came from the hub's model catalog; absent when the runner's own probe answered. */
    val catalogRevision: Long? = null,
    val availableModels: List<DshModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/**
 * `DshModelSummary` (`shared/src/apiTypes.ts`). The catalog's fields are
 * nullable with defaults: a hub without the catalog, or a runner answering
 * for itself, gives `modelId` and `name` only, and the rows are plain.
 */
@Serializable
data class DshModelSummary(
    val modelId: String,
    val name: String? = null,
    /** Set when the hub's model catalog answered: the gateway the model lives on. */
    val sourceId: String? = null,
    /** That gateway's name; rows of one gateway sit under it. */
    val sourceName: String? = null,
    /** `false` = shown but not pickable on this machine, with [unavailableReason] saying why. */
    val available: Boolean? = null,
    /** The hub's code of why not (`machine-offline`, `machine-old-runner`, `no-key`, `not-mounted`, …). */
    val unavailableReason: String? = null,
    /** The model the session is on right now (a session-scoped list only). */
    val isCurrent: Boolean? = null,
)

/** `AcpCatalogModelSummary` (`shared/src/apiTypes.ts`) — Hermes/Berry model discovery rows. */
@Serializable
data class AcpCatalogModelSummary(
    val modelId: String,
    val name: String? = null,
)

/**
 * `GET /api/sessions/:id/hermes-models` (RPC-wrapped: check [success]).
 * Ported from `HermesModelsResponse` (`shared/src/apiTypes.ts`). Model ids
 * are opaque `provider:model` picker values (ListHermesModels over the
 * session's ACP connection) and must be sent back verbatim when switching.
 */
@Serializable
data class HermesModelsResponse(
    val success: Boolean,
    val availableModels: List<AcpCatalogModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
)

/**
 * `GET /api/sessions/:id/zcode-models` (RPC-wrapped: check [success]).
 * Same shape as [HermesModelsResponse]: model ids are opaque
 * `providerId\modelId` config-option values (ListZcodeModels over the
 * session's ACP connection) and must be sent back verbatim when switching.
 */
@Serializable
data class ZcodeModelsResponse(
    val success: Boolean,
    val availableModels: List<AcpCatalogModelSummary>? = null,
    val currentModelId: String? = null,
    val error: String? = null,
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

/** `POST /api/sessions/:id/upload` and `POST /api/sessions/:id/uploads/:uploadId/finalize`. */
@Serializable
data class UploadFileResponse(
    val success: Boolean,
    /** Pass through as `AttachmentMetadata.path` when sending the message. */
    val path: String? = null,
    val error: String? = null,
    val code: String? = null,
)

/** `POST /api/sessions/:id/uploads` (`InitChunkedUploadResponse`). */
@Serializable
data class InitChunkedUploadResponse(
    val success: Boolean,
    val uploadId: String? = null,
    val chunkSize: Int? = null,
    val maxUploadBytes: Long? = null,
    val error: String? = null,
    val code: String? = null,
)

/** `POST /api/sessions/:id/uploads/:uploadId/chunk?index=<n>` (`UploadChunkResponse`). */
@Serializable
data class UploadChunkResponse(
    val success: Boolean,
    val receivedBytes: Long? = null,
    val error: String? = null,
    val code: String? = null,
)

/** `POST /api/sessions/:id/uploads/:uploadId/abort` (`AbortChunkedUploadResponse`). */
@Serializable
data class AbortChunkedUploadResponse(
    val success: Boolean,
    val error: String? = null,
    val code: String? = null,
)

/** `GET /api/sessions/:id/messages/:messageId` — full untruncated message (`R3-12`). */
@Serializable
data class SingleMessageResponse(
    val message: DecryptedMessage,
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
 * absent (older hub) ⇒ off.
 */
@Serializable
data class HubSettingsResponse(
    val translateInputByDefault: Boolean = false,
    val autoBridgeTransientModelErrors: Boolean? = null,
)

/** `inputTranslation` in `GET /api/features` — true when the hub has a translation provider. */
@Serializable
data class InputTranslationFeature(
    val available: Boolean = false,
)

/**
 * `GET /api/features` — only the fields a native client branches on.
 * [inputTranslation] is optional on the wire; absent ⇒ unavailable.
 */
@Serializable
data class FeaturesResponse(
    val inputTranslation: InputTranslationFeature? = null,
    /** The hub's GitHub PR awareness; absent when it does not know the feature. */
    val githubPrAwareness: GithubPrAwarenessFeature? = null,
    /** Estate-overridable PR chip display profile (`pr-chip-display.json`). */
    val prChipDisplay: PrChipDisplayProfile? = null,
    /** Developer-mode telemetry level (`0` = off, `>0` = on). */
    val telemetryLevel: Int = 0,
    /**
     * Telemetry capability bit (web `telemetry: true`): an old hub without
     * the ingest endpoints omits it, and the client's telemetry SDK
     * self-disables. Absent ⇒ not capable.
     */
    val telemetry: Boolean? = null,
) {
    val inputTranslationAvailable: Boolean get() = inputTranslation?.available == true
}

/** `githubPrAwareness` in `GET /api/features`: whether PR chips show and sessions may link to pull requests, and where that comes from. */
@Serializable
data class GithubPrAwarenessFeature(
    val enabled: Boolean,
    /** `env` (pinned by `HAPI_GITHUB_PR_AWARENESS`, not to be changed here), `file` or `default`. */
    val source: String,
)

/** `PATCH /api/features` body (web `patchFeatures`): the GitHub PR awareness, on or off. */
@Serializable
data class UpdateFeaturesRequest(
    val githubPrAwareness: Boolean,
)

/**
 * `POST /api/voice/transcription/realtime-token` body (web client.ts
 * `fetchRealtimeTranscriptionToken`): a short-lived credential for the
 * provider's streaming websocket. Slice C-③.
 */
@Serializable
data class RealtimeTranscriptionTokenRequest(
    val provider: String,
    val language: String? = null,
)

/** Response of the realtime-token endpoint. */
@Serializable
data class RealtimeTranscriptionTokenResponse(val token: String)
