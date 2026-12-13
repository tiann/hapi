package app.hapi.companion.feature.chat

import android.content.Context
import app.hapi.companion.R
import app.hapi.companion.feature.sessions.modelUnavailableReason
import app.hapi.protocol.catalog.ModelCatalog
import app.hapi.protocol.wire.ModelFallbackNote
import app.hapi.protocol.wire.ModelPlanStaleNote
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import app.hapi.protocol.wire.modelFallbackNote
import app.hapi.protocol.wire.modelPlanStaleNote
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update

/**
 * The two notes the hub keeps on a session's model, as the chat shows them
 * (web `ModelFallbackNotice`):
 *
 * - a stale plan: the hub's model catalog changed under the running session
 *   and the change could not be given to its process. It says why, and that a
 *   reopen picks the change up;
 * - a fallback: the session runs on another model than the one it was planned
 *   on — which one it runs on, which one was planned, and why.
 *
 * Either leaves by itself when the hub clears it, and can be closed for the
 * record it was closed on (a later record is said again).
 */
data class ModelNotes(
    /** Null when the hub keeps no such record, or it was closed for the record it was closed on. */
    val planStale: ModelPlanStaleNote? = null,
    /** Null likewise. */
    val fallback: ModelFallbackNote? = null,
    /** The names of the gateways the lists in hand name, by the hub's id of a gateway: what puts a model's gateway beside its name. */
    val gateways: Map<String, String> = emptyMap(),
) {
    val shown: Boolean get() = planStale != null || fallback != null
}

/** Which records were closed, by the moment the hub recorded them: the same record stays closed, a later one is said again. */
data class ClosedModelNotes(val planStaleAt: Long? = null, val fallbackAt: Long? = null)

/** The notes a session's metadata carries, less the ones closed for the record they were closed on. */
internal fun modelNotes(
    metadata: SessionMetadata?,
    closed: ClosedModelNotes,
    gateways: Map<String, String> = emptyMap(),
): ModelNotes = ModelNotes(
    planStale = metadata?.modelPlanStaleNote()?.takeIf { it.at != closed.planStaleAt },
    fallback = metadata?.modelFallbackNote()?.takeIf { it.at != closed.fallbackAt },
    gateways = gateways,
)

/** Why a plan went stale, as the hub codes it (web `PLAN_STALE_CODES`); a code that is not here is shown as it is. */
fun planStaleReasonRes(code: String): Int? = when (code) {
    "gateway-changed" -> R.string.model_catalog_plan_stale_reason_gateway_changed
    "push-failed" -> R.string.model_catalog_plan_stale_reason_push_failed
    else -> null
}

/** A note's words: a title and a body. */
data class ModelNoteWords(val title: String, val body: String)

/** The stale-plan note's words: why, in the page's words, or as the hub's code when it is not one of the two known. */
fun planStaleWords(context: Context, note: ModelPlanStaleNote): ModelNoteWords = ModelNoteWords(
    title = context.getString(R.string.model_catalog_plan_stale_title),
    body = context.getString(
        R.string.model_catalog_plan_stale_body,
        planStaleReasonRes(note.reasonCode)?.let(context::getString) ?: note.reasonCode,
    ),
)

/**
 * The fallback note's words (web `withGateway`): which model it runs on,
 * which one was planned — each with its gateway's name when the page knows
 * the gateway — and why, in the picker rows' words for the hub's code.
 */
fun fallbackWords(context: Context, note: ModelFallbackNote, gateways: Map<String, String>): ModelNoteWords = ModelNoteWords(
    title = context.getString(R.string.model_catalog_fallback_title),
    body = context.getString(
        R.string.model_catalog_fallback_body,
        modelWithGateway(context, note.to, note.toSourceId, gateways),
        modelWithGateway(context, note.from, note.fromSourceId, gateways),
        modelUnavailableReason(context, note.reasonCode),
    ),
)

/**
 * A model the hub recorded, with its gateway's name when known. The hub
 * records no model (`to` empty) when it started the session on the machine's
 * own default: that is said in words, not left blank.
 */
private fun modelWithGateway(context: Context, model: String, sourceId: String?, gateways: Map<String, String>): String {
    val name = ModelCatalog.sessionModelName(model).trim()
    if (name.isEmpty()) return context.getString(R.string.model_catalog_fallback_machine_default)
    val gateway = sourceId?.let(gateways::get)
    return if (gateway != null) {
        context.getString(R.string.model_catalog_fallback_model_on_gateway, name, gateway)
    } else {
        name
    }
}

/**
 * What the chat shows of the hub's notes on the session's model, and which of
 * them were closed: the notes follow the session's detail (they leave by
 * themselves when the hub clears them), and a close is kept against the moment
 * the hub recorded, so that the same record stays closed and a later record is
 * said again (web `ModelFallbackNotice`).
 */
class ModelNotesTracker(scope: CoroutineScope, detail: Flow<Session?>, gateways: Flow<Map<String, String>>) {
    private val closed = MutableStateFlow(ClosedModelNotes())

    val notes: StateFlow<ModelNotes> = combine(detail, gateways, closed) { session, names, shut ->
        modelNotes(session?.metadata, shut, names)
    }.stateIn(scope, SharingStarted.Eagerly, ModelNotes())

    /** Closes the stale-plan note for the record it is now; a record the hub writes later is said again. */
    fun closePlanStale() {
        notes.value.planStale?.let { note -> closed.update { it.copy(planStaleAt = note.at) } }
    }

    /** Closes the fallback note likewise. */
    fun closeFallback() {
        notes.value.fallback?.let { note -> closed.update { it.copy(fallbackAt = note.at) } }
    }
}
