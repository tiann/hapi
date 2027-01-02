package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/**
 * Session agent state (`AgentStateSchema`, `shared/src/schemas.ts`). Pending
 * permission / input requests live here — they are NOT chat messages
 * (`docs/api/client-contract/rest.md`, plan "核心协议事实").
 *
 * Closed zod enums (`startingMode`, request `status`/`decision`) are kept as
 * raw strings on the wire so a hub that grows a new value can never make an
 * entire `Session` undecodable; interpret them via `app.hapi.protocol.catalog`.
 */
@Serializable
data class AgentState(
    val controlledByUser: Boolean? = null,
    /** `'local' | 'remote' | 'pty'` — mode the session was started in. */
    val startingMode: String? = null,
    /** Pending requests keyed by request id (the `:rid` in the approve/deny routes). */
    val requests: Map<String, AgentStateRequest>? = null,
    /** Resolved requests keyed by request id. */
    val completedRequests: Map<String, AgentStateCompletedRequest>? = null,
    /** Current actionable shared Codex proposal's tool-call id; null withdraws its menu. */
    val codexPlanProposalId: String? = null,
)

/**
 * One answer that a pending permission request accepts, in display order
 * (`PermissionOptionSchema`). Reply with its [id].
 */
@Serializable
data class PermissionOption(
    val id: String,
    /** `'allow'` replies on `/approve`; `'deny'` and `'abort'` on `/deny`. */
    val kind: String,
    /** The agent's own wording, or English text when [action] is set. */
    val label: String,
    /** Set when HAPI words the option, so that the app can translate it. */
    val action: String? = null,
    /** `'once' | 'session' | 'permanent'`. */
    val scope: String? = null,
    /** What `allow_rules` covers: command patterns or file paths. */
    val rules: List<String>? = null,
)

/** A pending tool-permission / user-input request (`AgentStateRequestSchema`). */
@Serializable
data class AgentStateRequest(
    val tool: String,
    /** Tool arguments, shape depends on [tool] (zod `unknown`). */
    val arguments: JsonElement = JsonNull,
    val createdAt: Long? = null,
    /** Native correlation only; approve/deny uses the request map key. */
    val toolCallId: String? = null,
    /** Absent from older CLIs and for questions; the app then shows its built-in buttons. */
    val options: List<PermissionOption>? = null,
)

/** A resolved request (`AgentStateCompletedRequestSchema`). */
@Serializable
data class AgentStateCompletedRequest(
    val tool: String,
    val arguments: JsonElement = JsonNull,
    val createdAt: Long? = null,
    /** Native correlation only; approve/deny uses the request map key. */
    val toolCallId: String? = null,
    val completedAt: Long? = null,
    /** `'canceled' | 'denied' | 'approved'`. */
    val status: String,
    val reason: String? = null,
    val mode: String? = null,
    /** `'approved' | 'approved_for_session' | 'denied' | 'abort'`. */
    val decision: String? = null,
    val allowTools: List<String>? = null,
    /**
     * Answers to AskUserQuestion / request_user_input. Two wire formats:
     * flat `{question: string[]}` and nested `{question: {answers: string[]}}` —
     * kept raw until the permission-UX milestone needs them.
     */
    val answers: JsonElement? = null,
)
