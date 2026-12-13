package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import java.io.IOException

/**
 * What the hub's refusal of an answer means for the card that asked (web
 * `components/ToolCard/permissionReply.ts`).
 */

/**
 * The request the agent was waiting for is gone from the hub's record: it was
 * answered already — by an answer of this device's that never seemed to
 * arrive — or the agent withdrew it. A 409 is the request gone, unless it says
 * the session itself is not running.
 */
internal fun permissionRequestIsGone(error: Exception): Boolean =
    error is ApiError && (error.status == 404 || (error.status == 409 && error.code != "session_inactive"))

/**
 * Whether the card the thread still shows may be out of date. It is when the
 * answer may have reached the agent all the same: the request is gone; the
 * answer was sent but the hub's could not be read (`engine_unresponsive`); or
 * the line failed with the request on it (an [IOException]: the hub may have
 * taken it before the connection dropped). It is not when nothing came of the
 * answer for a stated reason — the hub says in so many words that nothing was
 * asked of the agent (`rpc_target_missing`, `session_inactive`), it could not
 * get the agent's acknowledgement (502), or it refused the answer (any other
 * 4xx).
 */
internal fun permissionCardMayBeStale(error: Exception): Boolean {
    if (permissionRequestIsGone(error)) return true
    if (error is ApiError) {
        if (error.code == "engine_unresponsive") return true
        return !(error.code == "rpc_target_missing" || error.code == "session_inactive" ||
            error.status == 502 || (error.status in 400..499))
    }
    // What fetch says of a line that failed is a TypeError; here an IOException.
    return error is IOException
}
