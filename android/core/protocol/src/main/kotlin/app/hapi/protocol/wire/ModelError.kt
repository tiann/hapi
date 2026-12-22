package app.hapi.protocol.wire

import kotlinx.serialization.Serializable

/** `metadata.lastModelError` (shared `ModelErrorSchema`); the recovery prompt stays on the hub. */
@Serializable
data class ModelError(
    val eventId: String,
    val kind: String,
    val transient: Boolean = false,
    val rawSnippet: String = "",
    val priorAssistantClaimsDone: Boolean = false,
    val bridgedForEventId: String? = null,
    val retriedAndFailed: Boolean? = null,
    val supersededByUserTurn: Boolean? = null,
    val bridgeable: Boolean? = null,
    val acknowledgedAt: Long? = null,
) {
    /** Web `getModelErrorUiState() === 'recovered'`: the bridge resent the last message. */
    val recovered: Boolean get() = retriedAndFailed != true && bridgedForEventId == eventId

    /** Web `canShowModelErrorBridge`. */
    val canBridge: Boolean
        get() = transient && !recovered && retriedAndFailed != true &&
            supersededByUserTurn != true && bridgeable != false
}
