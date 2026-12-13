package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

/**
 * The two notes the hub keeps on a session's model, on the wire
 * (`MetadataSchema`): whole records read whole, half ones as nothing, and a
 * hub that writes neither (one from before them) still decodes. The names
 * are made up.
 */
class ModelNotesWireTest {

    @Test
    fun `a session carrying both notes decodes with each read whole`() {
        val metadata = HapiJson.decodeFromString<SessionMetadata>(
            """{"path":"/repo","host":"devbox",
                "modelFallback":{"from":"src_aaaaaaaa:made-up-big","fromSourceId":"src_aaaaaaaa","to":"","toSourceId":null,"at":1765000000000,"reasonCode":"machine-offline"},
                "modelPlanStale":{"reasonCode":"gateway-changed","at":1765000000001}}""",
        )
        assertEquals(
            ModelFallbackNote(
                from = "src_aaaaaaaa:made-up-big", fromSourceId = "src_aaaaaaaa",
                to = "", toSourceId = null, at = 1_765_000_000_000L, reasonCode = "machine-offline",
            ),
            metadata.modelFallbackNote(),
        )
        assertEquals(ModelPlanStaleNote(reasonCode = "gateway-changed", at = 1_765_000_000_001L), metadata.modelPlanStaleNote())
    }

    @Test
    fun `a record without its source ids and reason code is still whole`() {
        val metadata = HapiJson.decodeFromString<SessionMetadata>(
            """{"path":"/repo","host":"devbox","modelFallback":{"from":"made-up-big","to":"made-up-small","at":1765000000000}}""",
        )
        assertEquals(
            ModelFallbackNote(from = "made-up-big", fromSourceId = null, to = "made-up-small", toSourceId = null, at = 1_765_000_000_000L, reasonCode = ""),
            metadata.modelFallbackNote(),
        )
        assertNull(metadata.modelPlanStaleNote())
    }

    @Test
    fun `a half record is nothing, and does not fail the metadata`() {
        fun fallback(json: String): ModelFallbackNote? =
            HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox","modelFallback":$json}""").modelFallbackNote()
        assertNull(fallback(""""not an object""""))
        assertNull(fallback("""{"from":"made-up-big","at":1765000000000}"""))
        assertNull(fallback("""{"from":"made-up-big","to":"made-up-small"}"""))
        assertNull(fallback("""{"from":"made-up-big","to":"made-up-small","at":"1765000000000"}"""))
        assertNull(fallback("""{"from":7,"to":"made-up-small","at":1765000000000}"""))
        fun stale(json: String): ModelPlanStaleNote? =
            HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox","modelPlanStale":$json}""").modelPlanStaleNote()
        assertNull(stale("""{"reasonCode":"push-failed"}"""))
        assertNull(stale("""{"at":1765000000000}"""))
        assertNull(stale("""{"reasonCode":"push-failed","at":"1765000000000"}"""))
        // A number the wire writes with a fraction or an exponent is a number.
        assertEquals(1_765_000_000_000L, stale("""{"reasonCode":"push-failed","at":1.7650000000e12}""")?.at)
    }

    @Test
    fun `a hub that writes neither note, and one that clears them, decode the same as before`() {
        val plain = HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox"}""")
        assertNull(plain.modelFallback)
        assertNull(plain.modelPlanStale)
        val cleared = HapiJson.decodeFromString<SessionMetadata>("""{"path":"/repo","host":"devbox","modelFallback":null,"modelPlanStale":null}""")
        assertNull(cleared.modelFallbackNote())
        assertNull(cleared.modelPlanStaleNote())
    }
}
