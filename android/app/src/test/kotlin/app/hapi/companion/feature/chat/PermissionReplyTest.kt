package app.hapi.companion.feature.chat

import app.hapi.data.api.ApiError
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * What the hub's refusal of an answer means (web `components/ToolCard/permissionReply.ts`:
 * `requestIsGone`, `cardMayBeStale`).
 */
class PermissionReplyTest {
    @Test
    fun `the request is gone on a 404, and on a 409 unless it says the session is not running`() {
        assertTrue(permissionRequestIsGone(ApiError(404, code = "Request not found")))
        assertTrue(permissionRequestIsGone(ApiError(409, code = "already_answered")))
        assertTrue(permissionRequestIsGone(ApiError(409, code = "Request not pending")))
        assertFalse(permissionRequestIsGone(ApiError(409, code = "session_inactive")))
        assertFalse(permissionRequestIsGone(ApiError(400, code = "bad_request")))
        assertFalse(permissionRequestIsGone(IOException("reset")))
    }

    @Test
    fun `the card may be stale when the answer may have reached the agent all the same`() {
        // Gone, or the hub could not read the agent's acknowledgement.
        assertTrue(permissionCardMayBeStale(ApiError(404, code = "Request not found")))
        assertTrue(permissionCardMayBeStale(ApiError(409, code = "already_answered")))
        assertTrue(permissionCardMayBeStale(ApiError(504, code = "engine_unresponsive")))
        // The line failed with the request on it.
        assertTrue(permissionCardMayBeStale(IOException("reset")))
        // Not when nothing came of the answer for a stated reason. (A 409 `rpc_target_missing` is "gone" by
        // the web's own rule — any 409 but `session_inactive` — so the example here is not a 409.)
        assertFalse(permissionCardMayBeStale(ApiError(503, code = "rpc_target_missing")))
        assertFalse(permissionCardMayBeStale(ApiError(409, code = "session_inactive")))
        assertFalse(permissionCardMayBeStale(ApiError(502)))
        assertFalse(permissionCardMayBeStale(ApiError(400, code = "bad_request")))
        assertFalse(permissionCardMayBeStale(ApiError(429)))
    }
}
