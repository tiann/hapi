package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/**
 * Typed subset of the session `metadata` blob (`MetadataSchema`,
 * `shared/src/schemas.ts` — ~60 fields, most of them CLI/runner internals).
 * Only the fields a native client renders or branches on are modeled;
 * [HapiJson]'s `ignoreUnknownKeys` drops the rest on decode. This is safe
 * because clients never write metadata wholesale — mutations go through
 * dedicated REST endpoints (rename, summary, …).
 *
 * `path` and `host` are required, matching zod: the hub always writes them,
 * and the web client also fails the whole parse without them.
 */
@Serializable
data class SessionMetadata(
    val path: String,
    val host: String,
    val name: String? = null,
    val os: String? = null,
    val summary: MetadataSummary? = null,
    val machineId: String? = null,
    /** Agent flavor id (`claude`, `codex`, …) — resolve via `catalog.AgentFlavor`. */
    val flavor: String? = null,
    /** `'local' | 'remote' | 'pty'`. */
    val startingMode: String? = null,
    val lifecycleState: String? = null,
    val lastModelError: ModelError? = null,
    val worktree: WorktreeMetadata? = null,
    val capabilities: SessionCapabilities? = null,
    /** Loopback MCP URL when the session's CLI happy server is running. */
    val hapiMcpUrl: String? = null,
    val slashCommands: List<String>? = null,
    val hermesCatalogRevision: String? = null,
    val tools: List<String>? = null,
    // Per-flavor agent session ids (`MetadataSchema`) — the resume handle for
    // each CLI. Needed by the `SessionSummary.agentSessionId` projection
    // (`getSummaryAgentSessionId`, `shared/src/sessionSummary.ts`).
    val claudeSessionId: String? = null,
    val codexSessionId: String? = null,
    val geminiSessionId: String? = null,
    val opencodeSessionId: String? = null,
    val grokSessionId: String? = null,
    val hermesSessionId: String? = null,
    val agySessionId: String? = null,
    val cursorSessionId: String? = null,
    val kimiSessionId: String? = null,
    val copilotSessionId: String? = null,
    val piSessionId: String? = null,
    val dshSessionId: String? = null,
    /**
     * `metadata.codexRuntime` — an attached external Codex runtime. Only the
     * binding is modeled: it is part of the Codex dedup identity
     * ([NativeIdDedup]).
     */
    val codexRuntime: CodexRuntimeBinding? = null,
    /**
     * Hub-owned "translate my messages to English" toggle; written only via
     * `PATCH /api/sessions/:id {translateInput}`. Absent ⇒ off.
     */
    val translateInput: Boolean? = null,
    /**
     * `metadata.conversationHistoryPoints` — per-`localId` fork/rewind
     * boundaries (`z.record(z.string(), z.literal(true))`). Only entries the
     * client may act on are present, always `true`.
     */
    val conversationHistoryPoints: Map<String, Boolean>? = null,
    /**
     * `metadata.conversationHistoryDiverged` — set when the hub's native
     * history and the agent's own session file disagree (rewind outcome
     * unknown); history actions are refused while set.
     */
    val conversationHistoryDiverged: Boolean? = null,
    /**
     * `metadata.claudeRewind` — the CLI's durable re-arm record for a Claude
     * native rewind (`ClaudeRewindIntentSchema`), cleared once the dropped
     * turns have left the native active chain. While present the hub refuses
     * fork/rewind ("A Claude rewind is pending; send a message to settle it
     * first"), exactly like [conversationHistoryDiverged]. Clients branch on
     * presence only (web `isConversationHistoryBlocked`:
     * `Boolean(metadata.claudeRewind)`), so the value stays an opaque element:
     * a malformed value parses as absent on the hub and must not make the
     * whole session undecodable here.
     */
    val claudeRewind: JsonElement? = null,
    /**
     * `cursorMigrationState` (`MetadataSchema`, tiann/hapi#873) — drives the
     * migration banner while a legacy stream-json Cursor store is transplanted
     * to ACP: `'in_progress'` = banner spinner, `'ambiguous'` = migrator
     * refused (manual review), absent = no migration in flight. The hub clears
     * it in the same metadata write that flips `cursorSessionProtocol`, so the
     * banner disappears in the same SSE patch that re-renders the chat as ACP.
     * Nullable-with-default per the fork-extension precedent: older hubs never
     * send it and unknown future values stay opaque strings.
     */
    val cursorMigrationState: String? = null,
    /**
     * Provider-qualified Pi selection the hub persists alongside the legacy
     * bare modelId — disambiguates when two providers share a modelId (the
     * session config sheet resolves the thinking-level map through it).
     */
    val piSelectedModel: PiSelectedModelRef? = null,
    /**
     * `metadata.agyAvailableModes` — mode ids the session's agy ACP build
     * advertises. Gates agy's `auto` permission mode, which only some
     * builds/platforms offer; the CLI publishes it from ACP `session/new`.
     */
    val agyAvailableModes: List<String>? = null,
)

/** `metadata.piSelectedModel` — `{provider, modelId}` (`MetadataSchema`). */
@Serializable
data class PiSelectedModelRef(
    val provider: String,
    val modelId: String,
)

/** `metadata.summary` on the detail session (`{text, updatedAt}`). */
@Serializable
data class MetadataSummary(
    val text: String,
    val updatedAt: Long,
)

/** `WorktreeMetadataSchema`. */
@Serializable
data class WorktreeMetadata(
    val basePath: String,
    val branch: String,
    val name: String,
    val worktreePath: String? = null,
    val createdAt: Long? = null,
)

/** `SessionCapabilitiesSchema`. */
@Serializable
data class SessionCapabilities(
    val concurrentClients: Boolean? = null,
    val terminal: Boolean? = null,
    val conversationHistory: ConversationHistoryCapabilities? = null,
)

/** `ConversationHistoryCapabilitiesSchema` — all flags gate with `== true`. */
@Serializable
data class ConversationHistoryCapabilities(
    val forkCurrent: Boolean? = null,
    val forkAtMessage: Boolean? = null,
    val rewindToMessage: Boolean? = null,
)

/** `metadata.codexRuntime` subset: the binding id only. */
@Serializable
data class CodexRuntimeBinding(
    val bindingId: String? = null,
)
