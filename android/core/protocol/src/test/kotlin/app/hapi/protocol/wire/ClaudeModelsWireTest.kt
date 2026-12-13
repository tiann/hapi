package app.hapi.protocol.wire

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The Claude model list on the wire (`shared/src/apiTypes.ts`
 * `ClaudeModelsResponse`): the value `claude --model` takes, which gateway
 * the model lives on, whether the machine can reach it and why not, and the
 * model the session is on. The names are made up.
 */
class ClaudeModelsWireTest {
    @Test
    fun `a claude list from the catalog decodes with every field`() {
        val response = HapiJson.decodeFromString<ClaudeModelsResponse>(
            """{"success":true,"catalogRevision":3,"availableModels":[
                {"value":"default","displayName":"gw-home Default","isCurrent":true},
                {"value":"src_aaaaaaaa:made-up-big","displayName":"Made-up Big","sourceId":"src_aaaaaaaa","sourceName":"gw-home",
                 "available":true,"effortLevels":["low","high"]},
                {"value":"src_bbbbbbbb:made-up-small[1m]","displayName":"Made-up Small (1M)","sourceId":"src_bbbbbbbb","sourceName":"gw-away",
                 "available":false,"unavailableReason":"machine-old-runner"}
            ]}""",
        )
        assertTrue(response.success)
        assertEquals(3L, response.catalogRevision)
        val rows = response.availableModels.orEmpty()
        assertEquals(listOf("default", "src_aaaaaaaa:made-up-big", "src_bbbbbbbb:made-up-small[1m]"), rows.map { it.value })
        assertEquals("default", rows[0].value)
        assertEquals("gw-home Default", rows[0].displayName)
        assertEquals(true, rows[0].isCurrent)

        assertEquals("Made-up Big", rows[1].displayName)
        assertEquals("src_aaaaaaaa", rows[1].sourceId)
        assertEquals("gw-home", rows[1].sourceName)
        assertEquals(true, rows[1].available)
        assertEquals(listOf("low", "high"), rows[1].effortLevels)

        assertEquals(false, rows[2].available)
        assertEquals("machine-old-runner", rows[2].unavailableReason)
        assertNull(rows[2].effortLevels)
    }

    @Test
    fun `a claude list from a hub without the catalog decodes too`() {
        val response = HapiJson.decodeFromString<ClaudeModelsResponse>(
            """{"success":true,"availableModels":[{"value":"sonnet","displayName":"Sonnet"},{"value":"made-up-model","displayName":"Made-up"}]}""",
        )
        assertNull(response.catalogRevision)
        val row = response.availableModels.orEmpty()[1]
        assertEquals("made-up-model", row.value)
        assertNull(row.sourceId)
        assertNull(row.available)
    }

}
