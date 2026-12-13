package app.hapi.protocol.wire

/**
 * The hub's record that a session runs on another model than the one it was
 * planned on (`metadata.modelFallback`): which one it runs on ([to]), which
 * one was planned ([from]), each with the hub's id of its gateway when it is
 * a catalog model's, when the hub recorded it, and its code of why.
 */
data class ModelFallbackNote(
    val from: String,
    val fromSourceId: String?,
    /** Empty when the hub started the session on the machine's own default model. */
    val to: String,
    val toSourceId: String?,
    /** When the hub recorded it (epoch ms): what a dismissal is kept against. */
    val at: Long,
    /** The hub's code of why the planned model could not be used — the picker rows' words. */
    val reasonCode: String,
)

/**
 * The hub's record that its model catalog changed under a running session
 * and the change could not be given to the session's process
 * (`metadata.modelPlanStale`): the session runs on what the list said before
 * the change until it is reopened. [reasonCode] is `gateway-changed` or
 * `push-failed`.
 */
data class ModelPlanStaleNote(
    val reasonCode: String,
    val at: Long,
)

/**
 * Web `readModelFallback`: the record when it is whole — `from` and `to`
 * strings, `at` a number — with what else it carries; null for no record or
 * a half one. The source ids and the reason code may be missing: then there
 * are none.
 */
fun SessionMetadata.modelFallbackNote(): ModelFallbackNote? {
    val record = modelFallback.objOrNull ?: return null
    val from = record["from"].stringOrNull ?: return null
    val to = record["to"].stringOrNull ?: return null
    val at = record["at"].doubleOrNull?.toLong() ?: return null
    return ModelFallbackNote(
        from = from,
        fromSourceId = record["fromSourceId"].stringOrNull,
        to = to,
        toSourceId = record["toSourceId"].stringOrNull,
        at = at,
        reasonCode = record["reasonCode"].stringOrNull.orEmpty(),
    )
}

/** Web `readModelPlanStale`: the record when it is whole — `reasonCode` a string, `at` a number; else null. */
fun SessionMetadata.modelPlanStaleNote(): ModelPlanStaleNote? {
    val record = modelPlanStale.objOrNull ?: return null
    val reasonCode = record["reasonCode"].stringOrNull ?: return null
    val at = record["at"].doubleOrNull?.toLong() ?: return null
    return ModelPlanStaleNote(reasonCode = reasonCode, at = at)
}
