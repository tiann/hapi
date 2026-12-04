package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * One local Codex session as listed by `GET /api/codex/sessions`
 * (`CodexLocalSessionSummary`, `shared/src/apiTypes.ts`; produced by
 * `hub/src/web/routes/codexDesktop.ts`). Messages are stripped server-side —
 * only the summary fields below ever travel.
 */
@Serializable
data class CodexLocalSessionSummary(
    val id: String,
    val title: String,
    val lastUserMessage: String? = null,
    val cwd: String? = null,
    /** Rollout file backing the session (`file`, always non-empty). */
    val file: String,
    /**
     * Epoch ms. The runner reports `statSync(rollout).mtimeMs` verbatim and the
     * hub forwards it unchanged, so it may carry a fractional part (see
     * [LenientEpochMs]); a plain `Long` here would fail the whole listing.
     */
    @Serializable(with = LenientEpochMs::class)
    val modifiedAt: Long,
    val originator: String? = null,
    val cliVersion: String? = null,
    val source: String? = null,
    /** `'user' | 'codex' | …` — Original badge when `'user'`. */
    val threadSource: String? = null,
    /** Non-blank ⇒ the session is a fork. */
    val forkedFromId: String? = null,
)

/**
 * `GET /api/codex/sessions?cwd=&machineId=` — flattened union, **not**
 * discriminated on HTTP status: a hub-side lookup failure still answers
 * HTTP 200 with `success:false, sessions:[]` (and a hard RPC failure answers
 * 503, which surfaces as `ApiError` before this body is decoded). Unlike the
 * other RPC-wrapped endpoints, the web caller deliberately ignores
 * `success` here (a failed probe yields an empty list) — callers decide.
 */
@Serializable
data class CodexLocalSessionsResponse(
    val success: Boolean = true,
    val sessions: List<CodexLocalSessionSummary> = emptyList(),
    /** Echoed back only when the request carried a `machineId`. */
    val machineId: String? = null,
    val error: String? = null,
)

/**
 * `POST /api/codex/sync-session` body (`CodexDesktopSyncRequest`,
 * `shared/src/apiTypes.ts`).
 *
 * Plain `T?` fields are omitted when null (`explicitNulls=false`), matching
 * the web client's `?? undefined` sends. [model] and [modelReasoningEffort]
 * are the exception: the hub distinguishes an **absent** key ("leave whatever
 * this session already has") from an explicit JSON `null` ("reset the
 * override") — `parseSyncSessionRequest` uses `hasOwnProperty`, and only
 * forwards the override when `!== undefined`. Web's import-at-create path
 * sends `model: resolvedModel ?? null` / `modelReasoningEffort:
 * resolvedModelReasoningEffort ?? null`, so a thread that already has an
 * override and is re-imported with "Default" selected clears it. Both are
 * therefore [OptionalField] (the [SessionPatch] convention): the bulk import
 * leaves them [OptionalField.Absent], the import-at-create path always sends
 * [OptionalField.Present] — holding the chosen id, or `null` for Default.
 * Encode with [toJson] / `CodexDesktopSyncRequestJson`, never the plugin
 * serializer (it would drop the explicit nulls).
 */
data class CodexDesktopSyncRequest(
    val sessionIds: List<String>,
    val cwd: String? = null,
    val machineId: String? = null,
    val model: OptionalField<String?> = OptionalField.Absent,
    val modelReasoningEffort: OptionalField<String?> = OptionalField.Absent,
    val serviceTier: String? = null,
    /** `'default' | 'plan'`; always sent by the import-at-create caller. */
    val collaborationMode: String? = null,
    val yolo: Boolean? = null,
) {
    /** Wire form: see the class doc for the absent-vs-null rules. */
    fun toJson(): JsonObject = buildJsonObject {
        put("sessionIds", JsonArray(sessionIds.map(::JsonPrimitive)))
        cwd?.let { put("cwd", it) }
        machineId?.let { put("machineId", it) }
        putOptional("model", model)
        putOptional("modelReasoningEffort", modelReasoningEffort)
        serviceTier?.let { put("serviceTier", it) }
        collaborationMode?.let { put("collaborationMode", it) }
        yolo?.let { put("yolo", it) }
    }

    private fun JsonObjectBuilder.putOptional(key: String, field: OptionalField<String?>) {
        when (field) {
            OptionalField.Absent -> Unit
            is OptionalField.Present -> put(key, field.value?.let(::JsonPrimitive) ?: JsonNull)
        }
    }
}

/**
 * `POST /api/codex/sync-session` reply (`CodexDesktopScriptResponse`) — the
 * hub reuses one loose script-shaped envelope across desktop-helper calls.
 * Sync failures are **HTTP 200** with `success:false` + [error]; callers
 * must check [success]. Only [syncedCount]/[sessionIds]/[hapiSessionIds]
 * concern the import flows (the desktop-launch fields belong to sibling
 * endpoints that share the schema).
 */
@Serializable
data class CodexDesktopScriptResponse(
    val success: Boolean = true,
    val message: String? = null,
    val pid: Long? = null,
    val command: String? = null,
    val script: String? = null,
    val cwd: String? = null,
    val output: String? = null,
    val error: String? = null,
    val codexDesktopRunning: Boolean? = null,
    val codexClientAvailable: Boolean? = null,
    /** Number of sessions the hub actually imported. */
    val syncedCount: Int? = null,
    val sessionIds: List<String>? = null,
    /** Created Hapi session ids, parallel to [sessionIds] when present. */
    val hapiSessionIds: List<String>? = null,
)

/**
 * `POST /api/codex/archive-session` body — `machineId` travels only when the
 * caller has one; null is omitted (`explicitNulls=false`), matching the web
 * client's `{sessionId, machineId: machineId ?? undefined}` (slice B).
 */
@Serializable
data class CodexArchiveSessionRequest(
    val sessionId: String,
    val machineId: String? = null,
)

/**
 * `POST /api/codex/archive-session` reply (`CodexArchiveSessionResponse`) —
 * flattened union: success carries [archivedPath], failure is HTTP 200 with
 * `success:false` + [error] (web `handleArchiveCodexImportSession` throws on
 * it). Added in slice B (duplicate-merge confirm + archive/restart).
 */
@Serializable
data class CodexArchiveSessionResponse(
    val success: Boolean = true,
    val archivedPath: String? = null,
    val machineId: String? = null,
    val error: String? = null,
)

/**
 * `GET /api/codex/status` reply (`CodexDesktopStatusResponse`) — liveness
 * probe for the restart affordance. `codexClientAvailable=false` means the
 * client is not installed/findable and the restart call must not be sent.
 */
@Serializable
data class CodexDesktopStatusResponse(
    val success: Boolean = true,
    val codexDesktopRunning: Boolean? = null,
    val codexClientAvailable: Boolean = false,
)

/**
 * One duplicate group: the local Codex thread that produced several Hapi
 * sessions (`hapiSessionIds`), the survivor after merging
 * ([canonicalSessionId]), and what the merge removed ([removedSessionIds]).
 */
@Serializable
data class CodexDuplicateSessionGroup(
    val codexSessionId: String,
    val hapiSessionIds: List<String> = emptyList(),
    val canonicalSessionId: String? = null,
    val removedSessionIds: List<String>? = null,
)

/**
 * `POST /api/codex/duplicate-sessions` reply (`CodexDuplicateSessionsResponse`)
 * — detection scope is exactly the request's `sessionIds`; failures are HTTP
 * 200 with `success:false` + [error] and must not disturb the already
 * completed import (web only toasts them).
 */
@Serializable
data class CodexDuplicateSessionsResponse(
    val success: Boolean = true,
    val duplicates: List<CodexDuplicateSessionGroup> = emptyList(),
    val error: String? = null,
)

/**
 * `POST /api/codex/merge-duplicate-sessions` reply
 * (`CodexMergeDuplicateSessionsResponse`) — [merged] reuses the group shape
 * so the caller can resolve the redirect target from the survivors'
 * [CodexDuplicateSessionGroup.canonicalSessionId].
 */
@Serializable
data class CodexMergeDuplicateSessionsResponse(
    val success: Boolean = true,
    val merged: List<CodexDuplicateSessionGroup> = emptyList(),
    val mergedCount: Int = 0,
    val error: String? = null,
)
