package app.hapi.protocol.chat

import app.hapi.protocol.wire.isSessionTaskMessageLocalId
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * The protocol's one rule for "a prompt a task inserted" (web
 * `isSessionTaskMessageLocalId`, `shared/src/sessionTasks.ts`): the `hapi-task:`
 * `localId` prefix. The queued row and the sent bubble read the same rule —
 * the task tracks such a row, so it offers Skip, never Edit, Steer, or a
 * manual "send now".
 */
class SessionTaskMessageRuleTest {
    @Test
    fun `recognizes every task message localId`() {
        assertTrue(isSessionTaskMessageLocalId("hapi-task:t1:1"))
        assertTrue(isSessionTaskMessageLocalId("hapi-task:abc:12"))
        // The prefix is the whole rule: any task id and run number ride behind it.
        assertTrue(isSessionTaskMessageLocalId("hapi-task:"))
    }

    @Test
    fun `refuses everything else`() {
        assertFalse(isSessionTaskMessageLocalId("hapi-job-wake:abc:3"))
        assertFalse(isSessionTaskMessageLocalId("local-4"))
        assertFalse(isSessionTaskMessageLocalId("HAPI-TASK:t1:1"))
        assertFalse(isSessionTaskMessageLocalId(""))
        assertFalse(isSessionTaskMessageLocalId(null))
    }
}
