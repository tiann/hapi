package app.hapi.companion.feature.chat

import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.Session
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest

/**
 * The tracker behind the chat's notes: they follow the session's detail, a
 * close is kept against the record it was closed on, and the gateways' names
 * follow the lists in hand. The names are made up.
 */
class ModelNotesTrackerTest {

    /** A live session whose metadata carries the two notes; a null `at` leaves that note out. */
    private fun detail(fallbackAt: Long? = null, staleAt: Long? = null): Session {
        val text = """{"path":"/repo","host":"devbox"""" +
            (if (fallbackAt != null) ""","modelFallback":{"from":"src_aaaaaaaa:made-up-big","fromSourceId":"src_aaaaaaaa","to":"","toSourceId":null,"at":$fallbackAt,"reasonCode":"machine-offline"}""" else "") +
            (if (staleAt != null) ""","modelPlanStale":{"reasonCode":"push-failed","at":$staleAt}""" else "") +
            "}"
        val metadata: SessionMetadata = HapiJson.decodeFromString(text)
        return Session(
            id = "s1", namespace = "default", seq = 1, createdAt = 1, updatedAt = 1, active = true,
            metadata = metadata, metadataVersion = 1, agentState = null, agentStateVersion = 1,
            thinking = false, thinkingAt = 0, model = null, effort = null, permissionMode = null,
        )
    }

    @Test
    fun `the notes follow the detail, a close holds for that record, a later one is said again, a cleared one leaves`() = runTest {
        val detail = MutableStateFlow<Session?>(null)
        val gateways = MutableStateFlow<Map<String, String>>(emptyMap())
        // The tracker's own scope on the test's scheduler: a scope the test suspends on would only run while it does.
        val scope = CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler))
        val tracker = ModelNotesTracker(scope, detail, gateways)
        advanceUntilIdle()
        assertEquals(ModelNotes(), tracker.notes.value)

        detail.value = detail(fallbackAt = 1000, staleAt = 2000)
        gateways.value = mapOf("src_aaaaaaaa" to "gw-home")
        advanceUntilIdle()
        assertEquals(1000, tracker.notes.value.fallback?.at)
        assertEquals(2000, tracker.notes.value.planStale?.at)
        assertEquals(mapOf("src_aaaaaaaa" to "gw-home"), tracker.notes.value.gateways)

        tracker.closePlanStale()
        advanceUntilIdle()
        assertNull(tracker.notes.value.planStale)
        assertEquals(1000, tracker.notes.value.fallback?.at)

        // The same stale record comes round again with the detail: stays closed. A later one: said again.
        detail.value = detail(fallbackAt = 1000, staleAt = 2000)
        advanceUntilIdle()
        assertNull(tracker.notes.value.planStale)
        detail.value = detail(fallbackAt = 1000, staleAt = 5000)
        advanceUntilIdle()
        assertEquals(5000, tracker.notes.value.planStale?.at)

        tracker.closeFallback()
        advanceUntilIdle()
        assertNull(tracker.notes.value.fallback)

        // The hub clears both: nothing is shown.
        detail.value = detail()
        advanceUntilIdle()
        // The gateways' names stay: the lists in hand still name them.
        assertEquals(ModelNotes(gateways = mapOf("src_aaaaaaaa" to "gw-home")), tracker.notes.value)
        scope.cancel()
    }
}
