package app.hapi.companion.feature.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FollowSupersedingSessionTest {

    @Test
    fun `merged redirect resolves surviving id when different`() {
        assertEquals("survivor", FollowSupersedingSession.getMergedSessionRedirectId("merged", "survivor"))
        assertNull(FollowSupersedingSession.getMergedSessionRedirectId("same", "same"))
        assertNull(FollowSupersedingSession.getMergedSessionRedirectId("same", "   "))
        assertNull(FollowSupersedingSession.getMergedSessionRedirectId("same", null))
    }

    @Test
    fun `superseding session follows only live null-to-replacement transition`() {
        assertEquals("fresh", FollowSupersedingSession.getSupersedingSessionId("source", "fresh"))
        assertNull(FollowSupersedingSession.getSupersedingSessionId("source", "source"))
        assertNull(FollowSupersedingSession.getSupersedingSessionId("source", "  "))

        assertFalse(
            FollowSupersedingSession.shouldFollowSupersedingSession(
                previous = null,
                currentSessionId = "source",
                supersededBySessionId = "fresh",
            ),
        )
        assertFalse(
            FollowSupersedingSession.shouldFollowSupersedingSession(
                previous = ObservedSupersession("source", "fresh"),
                currentSessionId = "source",
                supersededBySessionId = "fresh",
            ),
        )
        assertTrue(
            FollowSupersedingSession.shouldFollowSupersedingSession(
                previous = ObservedSupersession("source", null),
                currentSessionId = "source",
                supersededBySessionId = "fresh",
            ),
        )
    }
}
