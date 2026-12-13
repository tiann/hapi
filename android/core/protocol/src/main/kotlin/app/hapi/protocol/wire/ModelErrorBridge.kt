package app.hapi.protocol.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonObject

/**
 * The hub's answer to `POST /api/sessions/:id/model-error/bridge` (web
 * `bridgeModelError`'s `{ ok: boolean; reason?: string }`): the CLI took the
 * bridge, or says in [reason] why it would not — `not_bridgeable` when it
 * said nothing more.
 */
@Serializable
data class ModelErrorBridgeResponse(
    val ok: Boolean,
    val reason: String? = null,
) {
    companion object {
        /**
         * The envelope of a body, or null when the body is not one: `ok` must
         * be a JSON boolean (web: `typeof body.ok === 'boolean'`). A page
         * from an auth gateway, an empty body, or an `{error}` object is not.
         */
        fun parse(text: String): ModelErrorBridgeResponse? {
            val body = runCatching { HapiJson.parseToJsonElement(text).jsonObject }.getOrNull() ?: return null
            val ok = (body["ok"] as? JsonPrimitive)?.takeIf { !it.isString }?.booleanOrNull ?: return null
            val reason = (body["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.content
            return ModelErrorBridgeResponse(ok = ok, reason = reason)
        }
    }
}

// What the chat shows of the hub's last model error and of a bridge (web
// `components/ModelErrorBanner.tsx`), read off the session's metadata.

/** A bridge the CLI would not take, for the error it was asked of: the banner says [reason] while that error is the one on record. */
data class ModelErrorBridgeFailure(val eventId: String, val reason: String)

/**
 * Web `getModelErrorUiState`: how the record stands — recovered, a bridge
 * that failed, unrecovered — or null: no error, or one acknowledged.
 */
val SessionMetadata?.modelErrorUiState: LastModelError.State?
    get() = this?.lastModelError?.uiState

/** The record the banner shows ([SessionMetadata.modelErrorUiState] non-null): null when there is none, or it was acknowledged. */
fun SessionMetadata?.modelErrorShown(): LastModelError? = this?.lastModelError?.takeIf { it.uiState != null }

/**
 * Web `canShowModelErrorBridge`: the "Bridge & retry" word shows for an
 * error that is unrecovered, transient, not superseded by a later user turn
 * and not known unbridgeable.
 */
fun LastModelError?.canShowModelErrorBridge(): Boolean {
    val error = this ?: return false
    return error.uiState == LastModelError.State.UNRECOVERED &&
        error.transient &&
        error.supersededByUserTurn != true &&
        error.bridgeable != false
}

/** [LastModelError.canShowModelErrorBridge] of the session's record. */
fun SessionMetadata?.canShowModelErrorBridge(): Boolean = this?.lastModelError.canShowModelErrorBridge()

/**
 * Web `isBridgeSettling`: true after the CLI accepted a bridge for
 * [pendingEventId] and before the metadata records how it went — recovered
 * (`bridgedForEventId`), failed, superseded or acknowledged — or moves on to
 * another error.
 */
fun SessionMetadata?.isModelErrorBridgeSettling(pendingEventId: String?): Boolean {
    val error = this?.lastModelError
    if (pendingEventId == null || error == null || error.eventId != pendingEventId) return false
    if (error.acknowledgedAt != null || error.retriedAndFailed == true || error.supersededByUserTurn == true) return false
    return error.bridgedForEventId != pendingEventId
}

/** Web `shouldKeepPendingBridge`: the latch holds only while the session is active and the bridge is still settling. */
fun shouldKeepPendingBridge(sessionActive: Boolean, settling: Boolean, aborted: Boolean = false): Boolean =
    sessionActive && settling && !aborted

/** Web `visibleBridgeFailureReason`: why a bridge failed, while the error it failed for is still the one on record. */
fun visibleBridgeFailureReason(failure: ModelErrorBridgeFailure?, currentEventId: String?): String? {
    if (failure == null || currentEventId == null || failure.eventId != currentEventId) return null
    return failure.reason
}
