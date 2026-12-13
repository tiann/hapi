package app.hapi.companion.feature.sessions

import app.hapi.data.api.ApiError
import app.hapi.protocol.wire.arrayOrNull
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.io.IOException
import kotlinx.serialization.json.Json

/**
 * Human-readable message for a reopen/resume failure (web
 * `formatReopenError`, `reopenError.ts`): the hub 422s with
 * `{error, missing: [...]}` when required metadata is gone (e.g. a Cursor
 * session without `cursorSessionId`); other errors carry `{error, code?}`.
 * Falls back to the raw exception message when the body is unparseable, and
 * to null when there is nothing of the hub's to read — a request the hub
 * never answered (web `hubNeverAnswered`) — so the caller says what the page
 * says of that rather than a line's own error text.
 */
fun formatReopenError(error: Exception): String? {
    if (hubNeverAnswered(error)) return null
    val fallback = error.message ?: return null
    val body = (error as? ApiError)?.body ?: return fallback
    val parsed = try {
        Json.parseToJsonElement(body).objOrNull
    } catch (_: Exception) {
        null
    } ?: return fallback
    val message = parsed["error"].stringOrNull ?: return fallback
    val missing = parsed["missing"].arrayOrNull?.mapNotNull { it.stringOrNull }.orEmpty()
    return if (missing.isEmpty()) message else "$message (missing: ${missing.joinToString(", ")})"
}

/**
 * Whether the request never got to be answered — the line failed (web
 * `hubNeverAnswered`: a request that timed out or could not be sent). Of
 * such a request there is nothing of the hub's to read.
 */
fun hubNeverAnswered(error: Exception): Boolean = error is IOException

/**
 * The hub's own sentence for a failed archive (`{ error, code }` on a 5xx),
 * rather than the HTTP status line the client wraps it in (web
 * `formatArchiveError`). `null` when there is nothing readable, so the dialog
 * can say "operation failed" instead.
 */
fun formatArchiveError(error: Exception): String? {
    if (error !is ApiError) {
        if (hubNeverAnswered(error)) return null
        return error.message?.takeIf { it.isNotEmpty() }
    }
    val body = error.body
    val hubSentence = body?.let { source ->
        try {
            Json.parseToJsonElement(source).objOrNull?.get("error").stringOrNull
        } catch (_: Exception) {
            null
        }
    }
    return hubSentence ?: error.message?.takeIf { it.isNotEmpty() }
}
