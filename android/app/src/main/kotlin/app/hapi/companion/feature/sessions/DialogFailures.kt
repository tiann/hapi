package app.hapi.companion.feature.sessions

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import app.hapi.companion.R
import app.hapi.data.api.ApiError
import app.hapi.data.api.isLiveAttachedJobRefusal
import app.hapi.protocol.wire.objOrNull
import app.hapi.protocol.wire.stringOrNull
import java.io.IOException
import kotlinx.serialization.json.Json

/**
 * What to say of a request the hub refused (web `apiErrorMessage`): the hub's
 * own sentence from `{error}`, rather than the envelope the client wraps an
 * answer in; else the body's `code`; else [fallback]. Of a request that never
 * became the hub's to answer — not an [ApiError] — whatever the line said of
 * it, else [fallback].
 */
fun apiErrorMessage(error: Exception, fallback: String): String {
    if (error !is ApiError) return error.message?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
    val hubSentence = error.body?.let { body ->
        try {
            Json.parseToJsonElement(body).objOrNull?.get("error").stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Exception) {
            null
        }
    }
    return hubSentence ?: error.code?.trim()?.takeIf { it.isNotEmpty() } ?: fallback
}

/**
 * What a dialog that asked for something knows of its refusal (web
 * `ConfirmDialog` + `DeleteSessionDialog` + `deleteSessionError.ts`).
 */
sealed interface DialogRefusal {
    /** `DELETE` answered 409 because the session is still active (archive it first). */
    data object SessionActive : DialogRefusal

    /** `DELETE` answered 409 `attached_job_running` naming the job still reporting (`dialog.delete.liveMeter`). */
    data class LiveJob(val jobLabel: String) : DialogRefusal

    /** `DELETE` answered 409 because a running attached job outlives the session (`dialog.delete.attachedJobConflict`). */
    data object AttachedJobConflict : DialogRefusal

    /** The request never got an answer (web `hubNeverAnswered`): there is nothing of the hub's to read. */
    data object HubUnreachable : DialogRefusal

    /**
     * The hub refused to move the session onto a model it cannot use where
     * the session runs (`model_unavailable`): [reasonCode] is the hub's code
     * of why (`machine-offline`, …), null when it gave none. The page says
     * the reason in its own words (web `modelSwitchRefusalMessage`), not the
     * hub's sentence.
     */
    data class ModelUnavailable(val reasonCode: String?) : DialogRefusal

    /** What is known of the refusal: the hub's sentence, or the line's; empty when neither has one. */
    data class Said(val message: String) : DialogRefusal
}

/** Of any request but a delete's (fork / rewind). */
fun dialogRefusal(error: Exception): DialogRefusal =
    if (error is IOException) DialogRefusal.HubUnreachable else DialogRefusal.Said(apiErrorMessage(error, ""))

/** The hub's code of a refused model switch: `POST /sessions/:id/model` answers 409 with it and a `reasonCode`. */
private const val MODEL_UNAVAILABLE_CODE = "model_unavailable"

/**
 * Of a model switch the hub refused because the model cannot be used where
 * the session runs — `model_unavailable` (web `modelSwitchRefusalMessage`'s
 * first test): the hub's reason code, for the page to put in words. Null for
 * any other failure, and for a request that never became the hub's to answer.
 */
fun modelUnavailableRefusal(error: Exception): DialogRefusal.ModelUnavailable? {
    if (error !is ApiError || error.code != MODEL_UNAVAILABLE_CODE) return null
    val reasonCode = error.body?.let { body ->
        try {
            Json.parseToJsonElement(body).objOrNull?.get("reasonCode").stringOrNull
        } catch (_: Exception) {
            null
        }
    }
    return DialogRefusal.ModelUnavailable(reasonCode)
}

/**
 * Of a change to the session's settings the hub refused: [dialogRefusal],
 * except that a refused model switch is known by the hub's reason code, to be
 * said in the page's words.
 */
fun configChangeRefusal(error: Exception): DialogRefusal =
    modelUnavailableRefusal(error) ?: dialogRefusal(error)

/**
 * Of a delete the hub refused (`DELETE /sessions/:id`, or the erase of a job
 * record on the way to it): distinguishes the hub's two 409 conflicts —
 * a live attached job (`attached_job_running` / `attached_job_live`, with
 * optional `job.label`) vs `session_active` — before falling back to
 * [dialogRefusal].
 */
fun deleteRefusal(error: Exception): DialogRefusal {
    if (error is IOException) return DialogRefusal.HubUnreachable
    if (error is ApiError && error.status == 409) {
        val parsed = error.body?.let { body ->
            try {
                Json.parseToJsonElement(body).objOrNull
            } catch (_: Exception) {
                null
            }
        }
        if (isLiveAttachedJobRefusal(error)) {
            val label = parsed?.get("job")?.objOrNull?.get("label").stringOrNull?.trim()?.takeIf { it.isNotEmpty() }
            return if (label != null) DialogRefusal.LiveJob(label) else DialogRefusal.AttachedJobConflict
        }
        val hubSentence = parsed?.get("error").stringOrNull?.trim().orEmpty()
        if (hubSentence.contains("attached job", ignoreCase = true)) {
            return DialogRefusal.AttachedJobConflict
        }
        return DialogRefusal.SessionActive
    }
    return dialogRefusal(error)
}

/** The refusal in the page's words. */
@Composable
fun DialogRefusal.words(fallback: Int = R.string.dialog_error_default): String = words(LocalContext.current, fallback)

/**
 * The refusal in the page's words, for what is not composed (the body of a
 * toast); [fallback] is what is said when there is nothing of the hub's to
 * read (the web hands each caller's own sentence to `requestFailureMessage`).
 */
fun DialogRefusal.words(context: Context, fallback: Int = R.string.dialog_error_default): String = when (this) {
    DialogRefusal.SessionActive -> context.getString(R.string.sessions_error_delete_active)
    is DialogRefusal.LiveJob -> context.getString(R.string.sessions_delete_live_meter, jobLabel)
    DialogRefusal.AttachedJobConflict -> context.getString(R.string.sessions_delete_conflict)
    DialogRefusal.HubUnreachable -> context.getString(R.string.request_unreachable)
    is DialogRefusal.ModelUnavailable -> modelUnavailableReason(context, reasonCode)
    is DialogRefusal.Said -> message.ifEmpty { context.getString(fallback) }
}
