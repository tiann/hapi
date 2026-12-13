package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject

/**
 * The four flavors whose local history the create form imports via the generic REST pair
 * `GET /api/<route>/sessions` + `POST /api/<route>/import-sessions` (web `LocalSessionImportFlavor`).
 * Codex and Pi keep their dedicated wire types (`CodexImportApi.kt`, `PiImportApi.kt`).
 */
enum class LocalImportFlavor(val route: String) {
    Claude("claude"),
    Cursor("cursor"),
    Opencode("opencode"),
    Dsh("dsh"),
    ;

    companion object {
        fun of(agent: String?): LocalImportFlavor? = entries.firstOrNull { it.route == agent }
    }
}

/**
 * One local session listed by `GET /api/<flavor>/sessions` (web `LocalSessionListItem`,
 * `web/src/lib/localSessionImport.ts`). Flavor-specific extras arrive flattened onto the item;
 * [model] is kept so the dialog search matches it just as the web does.
 */
@Serializable
data class LocalSessionItem(
    val id: String,
    val title: String,
    val lastUserMessage: String? = null,
    val cwd: String? = null,
    /** Transcript / store file backing the session on the machine. */
    val file: String = "",
    /** Epoch ms. */
    val modifiedAt: Long = 0L,
    val model: String? = null,
    val messageCount: Long? = null,
    /** Set once this local session was already imported into HAPI. */
    val hapiSessionId: String? = null,
    /** `'importing' | 'complete' | 'failed' | 'diverged'` — raw enum-string. */
    val importState: String? = null,
)

/** `GET /api/<flavor>/sessions?cwd=&machineId=`. Soft failures are HTTP 200 `{success:false, sessions:[]}`. */
@Serializable
data class LocalSessionsResponse(
    val success: Boolean = true,
    val sessions: List<LocalSessionItem> = emptyList(),
    val machineId: String? = null,
    val error: String? = null,
)

/**
 * `POST /api/<flavor>/import-sessions` body (`LocalSessionImportPayload`).
 *
 * The hub's `extractLaunchConfig` (`createLocalSessionRoutes.ts`) checks **key presence** (`has('model')`,
 * `has('effort')`, `has('modelReasoningEffort')`, `has('permissionMode')`) so an explicit `null` clears a
 * stale selection on re-import, whereas omitting a key leaves it untouched (bulk imports, Cursor, or DSH
 * when no reasoning effort was chosen). Because `HapiJson` uses `explicitNulls = false`, [toJsonObject]
 * builds the exact JSON object with explicit [JsonNull] whenever an `include*` flag is true and its value
 * is null.
 */
data class LocalImportRequest(
    val sessionIds: List<String>,
    val cwd: String? = null,
    val machineId: String? = null,
    val includeModel: Boolean = false,
    val model: String? = null,
    val includeEffort: Boolean = false,
    val effort: String? = null,
    val includeModelReasoningEffort: Boolean = false,
    val modelReasoningEffort: String? = null,
    val includePermissionMode: Boolean = false,
    val permissionMode: String? = null,
) {
    fun toJsonObject(): JsonObject = buildJsonObject {
        put("sessionIds", buildJsonArray { sessionIds.forEach { add(JsonPrimitive(it)) } })
        cwd?.let { put("cwd", JsonPrimitive(it)) }
        machineId?.let { put("machineId", JsonPrimitive(it)) }
        if (includeModel) put("model", model?.let(::JsonPrimitive) ?: JsonNull)
        if (includeEffort) put("effort", effort?.let(::JsonPrimitive) ?: JsonNull)
        if (includeModelReasoningEffort) {
            put("modelReasoningEffort", modelReasoningEffort?.let(::JsonPrimitive) ?: JsonNull)
        }
        if (includePermissionMode) {
            put("permissionMode", permissionMode?.let(::JsonPrimitive) ?: JsonNull)
        }
    }
}

/** Per-item failure of `POST /api/<flavor>/import-sessions`. */
@Serializable
data class LocalImportError(
    val code: String? = null,
    val message: String? = null,
)

/**
 * One row of `POST /api/<flavor>/import-sessions` results. Generic routes emit both `sessionId` and
 * `<flavor>SessionId`, while `/api/cursor/import-sessions` emits only `cursorSessionId`; [nativeSessionId]
 * reads whichever key the route sent.
 */
@Serializable
data class LocalImportResult(
    val sessionId: String? = null,
    val claudeSessionId: String? = null,
    val cursorSessionId: String? = null,
    val opencodeSessionId: String? = null,
    val dshSessionId: String? = null,
    val piSessionId: String? = null,
    val hapiSessionId: String? = null,
    /** `'created' | 'updated' | 'unchanged'` — raw enum-string. */
    val action: String? = null,
    val appended: Long? = null,
    val error: LocalImportError? = null,
) {
    fun nativeSessionId(): String? =
        sessionId ?: claudeSessionId ?: cursorSessionId ?: opencodeSessionId ?: dshSessionId ?: piSessionId
}

/** `POST /api/<flavor>/import-sessions` reply. Batch counts are scored from [results], as on the web. */
@Serializable
data class LocalImportResponse(
    val success: Boolean = true,
    val results: List<LocalImportResult> = emptyList(),
    val machineId: String? = null,
    val error: String? = null,
)
