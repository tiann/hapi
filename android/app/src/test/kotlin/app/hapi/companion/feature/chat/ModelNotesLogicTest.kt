package app.hapi.companion.feature.chat

import app.hapi.companion.R
import app.hapi.protocol.wire.HapiJson
import app.hapi.protocol.wire.ModelPlanStaleNote
import app.hapi.protocol.wire.SessionMetadata
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * Which of the hub's notes on a session's model the chat shows (web
 * `ModelFallbackNotice`): both while the hub keeps them; a close holds for the
 * record it was closed on, and a later record is said again; they leave by
 * themselves when the hub clears them. The names are made up.
 */
class ModelNotesLogicTest {

    private val fallback =
        """{"from":"src_aaaaaaaa:made-up-big","fromSourceId":"src_aaaaaaaa","to":"","toSourceId":null,"at":1000,"reasonCode":"machine-offline"}"""
    private val stale = """{"reasonCode":"gateway-changed","at":2000}"""

    private fun metadata(modelFallback: String? = fallback, modelPlanStale: String? = stale): SessionMetadata =
        HapiJson.decodeFromString(
            """{"path":"/repo","host":"devbox"""" +
                (modelFallback?.let { ""","modelFallback":$it""" } ?: "") +
                (modelPlanStale?.let { ""","modelPlanStale":$it""" } ?: "") + "}",
        )

    @Test
    fun `both notes are shown while the hub keeps them`() {
        val notes = modelNotes(metadata(), ClosedModelNotes(), mapOf("src_aaaaaaaa" to "gw-home"))
        assertEquals(ModelPlanStaleNote(reasonCode = "gateway-changed", at = 2000), notes.planStale)
        assertEquals(1000, notes.fallback?.at)
        assertEquals("src_aaaaaaaa", notes.fallback?.fromSourceId)
        assertEquals(mapOf("src_aaaaaaaa" to "gw-home"), notes.gateways)
        assertTrue(notes.shown)
    }

    @Test
    fun `a close holds for the record it was closed on, and a later record is said again`() {
        val closed = ClosedModelNotes(planStaleAt = 2000, fallbackAt = 1000)
        val notes = modelNotes(metadata(), closed)
        assertNull(notes.planStale)
        assertNull(notes.fallback)
        assertFalse(notes.shown)
        // The same reason, recorded later: said again.
        val again = modelNotes(
            metadata(
                modelFallback = """{"from":"made-up-big","to":"","at":3000,"reasonCode":"machine-offline"}""",
                modelPlanStale = """{"reasonCode":"gateway-changed","at":4000}""",
            ),
            closed,
        )
        assertEquals(3000, again.fallback?.at)
        assertEquals(4000, again.planStale?.at)
    }

    @Test
    fun `the notes leave by themselves when the hub clears them, and a half record is no note`() {
        assertNull(modelNotes(metadata(modelFallback = null, modelPlanStale = null), ClosedModelNotes()).fallback)
        assertFalse(modelNotes(metadata(modelFallback = null, modelPlanStale = null), ClosedModelNotes()).shown)
        // Explicit nulls, as the hub clears them.
        val cleared = HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox","modelFallback":null,"modelPlanStale":null}""")
        assertFalse(modelNotes(cleared, ClosedModelNotes()).shown)
        // Half records: nothing, and nothing thrown.
        val half = modelNotes(
            metadata(modelFallback = """{"from":"made-up-big","at":1000}""", modelPlanStale = """{"at":2000}"""),
            ClosedModelNotes(),
        )
        assertFalse(half.shown)
        // No session yet.
        assertFalse(modelNotes(null, ClosedModelNotes()).shown)
    }

    @Test
    fun `the two reasons a plan goes stale have a sentence, and any other code is shown as it is`() {
        assertEquals(R.string.model_catalog_plan_stale_reason_gateway_changed, planStaleReasonRes("gateway-changed"))
        assertEquals(R.string.model_catalog_plan_stale_reason_push_failed, planStaleReasonRes("push-failed"))
        assertNull(planStaleReasonRes("made-up"))
        assertNull(planStaleReasonRes(""))
        assertNull(planStaleReasonRes("machine-offline"))
    }
}
