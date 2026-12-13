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
    /**
     * `metadata.promptTitle` (`MetadataSchema`): the title the hub makes out of
     * the session's first prompt for a session the agent never named. The last
     * source of a session's title before the path tail and the id
     * (`getSessionTitle`, `shared/src/sessionTitle.ts`): the chat header, the
     * list row and the share card all read it from here.
     */
    val promptTitle: String? = null,
    /**
     * `metadata.titleLocked` (`MetadataSchema`): the operator locked the title
     * so agent activity cannot rename the session. Written via
     * `PATCH /api/sessions/:id {titleLocked}` (the rename dialog's padlock) and
     * dropped by the hub together with a cleared `name`. Absent ⇒ unlocked.
     */
    val titleLocked: Boolean? = null,
    val os: String? = null,
    val summary: MetadataSummary? = null,
    val machineId: String? = null,
    /** Agent flavor id (`claude`, `codex`, …) — resolve via `catalog.AgentFlavor`. */
    val flavor: String? = null,
    /** `'local' | 'remote' | 'pty'`. */
    val startingMode: String? = null,
    val lifecycleState: String? = null,
    /** Hub-owned: when a Codex session was imported (a CLI's update-metadata cannot forge or erase it). */
    val codexImportedAt: Long? = null,
    /** The last model error the agent hit: the chat shows its banner, the list row its amber mark. */
    val lastModelError: LastModelError? = null,
    val worktree: WorktreeMetadata? = null,
    val capabilities: SessionCapabilities? = null,
    /** Loopback MCP URL when the session's CLI happy server is running. */
    val hapiMcpUrl: String? = null,
    val slashCommands: List<String>? = null,
    val tools: List<String>? = null,
    // Per-flavor agent session ids (`MetadataSchema`) — the resume handle for
    // each CLI. Needed by the `SessionSummary.agentSessionId` projection
    // (`getSummaryAgentSessionId`, `shared/src/sessionSummary.ts`).
    val claudeSessionId: String? = null,
    val codexSessionId: String? = null,
    val geminiSessionId: String? = null,
    val opencodeSessionId: String? = null,
    val grokSessionId: String? = null,
    val agySessionId: String? = null,
    val cursorSessionId: String? = null,
    val kimiSessionId: String? = null,
    val copilotSessionId: String? = null,
    val dshSessionId: String? = null,
    val hermesSessionId: String? = null,
    val berrySessionId: String? = null,
    /** ZCode bridge session id (lazy ids stable across bridge restarts). */
    val zcodeSessionId: String? = null,
    val piSessionId: String? = null,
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
     * Which protocol the session's Cursor CLI speaks (`'acp'` | `'stream-json'`).
     * With [cursorSessionId] it tells an ACP session, which can steer, from a
     * legacy stream-json one, which cannot (`isCursorAcpSession`).
     */
    val cursorSessionProtocol: String? = null,
    /** `metadata.agyProtocol` (`'acp'` for an ACP session): only those can steer (`isAgyAcpSession`). */
    val agyProtocol: String? = null,
    /**
     * `metadata.modelSourceId` (`MetadataSchema`): the hub's id of the gateway
     * the session's model is on, when the hub's model catalog placed it —
     * what tells two gateways' same-named models apart in the picker.
     */
    val modelSourceId: String? = null,
    /**
     * Provider-qualified Pi selection the hub persists alongside the legacy
     * bare modelId — disambiguates when two providers share a modelId (the
     * session config sheet resolves the thinking-level map through it).
     */
    val piSelectedModel: PiSelectedModelRef? = null,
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
     * `metadata.claudeRewind` (`MetadataSchema`): the durable re-arm record of
     * Claude's native rewind (`--resume-session-at`, v2.1.223+). Presence means
     * the native branch is still pending — the hub already cut the transcript
     * and the CLI keeps the boundary flag on every spawn until the dropped
     * turns leave the native active chain — so the hub refuses every history
     * RPC (fork/rewind) while it is set. Web `isConversationHistoryBlocked`
     * (`MessageActions.tsx`) hides the same entries off it; the chat reads it
     * through `claudeRewindPending` (`chat/ConversationHistoryActions.kt`).
     *
     * Kept as any JSON value on purpose: the hub's own schema closes this field
     * with `.catch(undefined)`, so a malformed value — an older hub's shape, a
     * garbage scalar — is dropped *alone*. Modeling it as a class would fail
     * the whole metadata decode and take `path`, `host`, `flavor`, `machineId`
     * and every other field with it.
     */
    val claudeRewind: JsonElement? = null,
    /** Hub-owned "translate my messages to English" toggle; written only via
     * `PATCH /api/sessions/:id {translateInput}`. Absent ⇒ off.
     */
    val translateInput: Boolean? = null,
    /**
     * `metadata.modelFallback` (`MetadataSchema`): the hub's record that the
     * session could not be started on the model it was planned on and runs
     * on another one; cleared when the planned model is back or the process
     * took a new plan. Kept as read and gone through field by field by
     * [modelFallbackNote] — it comes off the wire, and half a record says
     * nothing (web `readModelFallback`); modelling it as a class would let a
     * half one — or a value that is not an object at all — fail the whole
     * metadata, so it is kept as any JSON value.
     */
    val modelFallback: JsonElement? = null,
    /** `metadata.modelPlanStale`: the catalog changed under the running session and the change could not be given to its process; see [modelPlanStaleNote]. */
    val modelPlanStale: JsonElement? = null,
    /** `metadata.externalRefs`: linked GitHub PRs and cached forge snapshots. */
    val externalRefs: List<GithubPrExternalRef>? = null,
    /** Set when this session was superseded/reopened/migrated into a newer session. */
    val supersededBySessionId: String? = null,
    /**
     * `metadata.conversationBranch` (`MetadataSchema`): this session was
     * created by a portable branch that carries visible reference context
     * (never native session ids). The first user message of such a session
     * has a `localId` of `branch-<requestId>` and carries the imported
     * reference ahead of the `NEW_USER_INSTRUCTION:` marker — the chat splits
     * that row for display (`chat/branchImport.kt`), the header links back to
     * [ConversationBranchMetadata.sourceSessionId].
     */
    val conversationBranch: ConversationBranchMetadata? = null,
)

/**
 * `metadata.conversationBranch` (`MetadataSchema`, `shared/src/schemas.ts`).
 * Closed enums (`boundary`… `state`, `workspace`) stay raw strings so an
 * unknown future value cannot fail the whole metadata decode; interpret via
 * [ConversationBranchMetadata.isStarted] & friends.
 */
@Serializable
data class ConversationBranchMetadata(
    /** The HAPI session the reference context came from. */
    val sourceSessionId: String,
    val messageLocalId: String? = null,
    val messageId: String? = null,
    /** `'before' | 'after'` — which side of the boundary row was imported. */
    val boundary: String,
    /** Always `'visible-text'` on the wire (kept raw for future modes). */
    val mode: String,
    /** Guards a retried branch request against replaying a different one. */
    val requestFingerprint: String,
    /** `'launching' | 'started' | 'uncertain'` — a non-`started` state says so in the header. */
    val state: String,
    val createdAt: Long,
    /** How many reference entries the import carried. */
    val messageCount: Long,
    /** `'current' | 'worktree'`. */
    val workspace: String,
) {
    val isStarted: Boolean get() = state == "started"
}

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
    val forkLatestCompleted: Boolean? = null,
)
